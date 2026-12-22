// End-to-end check of NW_STORAGE=kv through the built Makers handler.
// Run `npm run build:makers` first. Each call uses a fresh handler request, so
// every step reads its data back from the in-memory KV namespace.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { handleKvBridgeRequest } from '../edge-functions/eowarden-kv.js';

const origin = 'https://vault.example.com';
const vars = {
  NW_STORAGE: 'kv',
  JWT_SECRET: 'j'.repeat(48),
  FIRST_ADMIN_INVITE_CODE: 'first-admin-invite',
  NW_KV_SECRET: 'k'.repeat(48),
  NODEWARDEN_PUBLIC_ORIGIN: origin,
};

test('register, log in, save a cipher and sync with KV storage', async () => {
  const values = new Map();
  const kv = { get: async (key) => values.get(key) ?? null, put: async (key, value) => { values.set(key, value); } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === '/eowarden-kv') return handleKvBridgeRequest(request, vars, kv);
    throw new Error('Unexpected network request to ' + request.url);
  };
  try {
    const { handleMakersRequest } = await import(new URL('../build/makers-handler.mjs', import.meta.url).href);
    const call = async (path, init = {}) => {
      const request = new Request(origin + path, { ...init, headers: { Origin: origin, ...(init.headers || {}) } });
      const response = await handleMakersRequest({ request, env: vars, clientIp: '203.0.113.7' }, () => ({}));
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };

    const register = await call('/api/accounts/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@example.com', masterPasswordHash: 'bWFzdGVyLWhhc2g=', key: '2.aaaa|bbbb|cccc',
        kdf: 0, kdfIterations: 600000, inviteCode: vars.FIRST_ADMIN_INVITE_CODE,
        keys: { publicKey: 'public-key', encryptedPrivateKey: '2.dddd|eeee|ffff' },
      }),
    });
    assert.equal(register.status, 200, JSON.stringify(register.body));
    assert.equal(register.body.role, 'admin');

    const token = await call('/identity/connect/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password', username: 'owner@example.com', password: 'bWFzdGVyLWhhc2g=',
        scope: 'api offline_access', client_id: 'web', deviceIdentifier: randomUUID(), deviceType: '9', deviceName: 'chrome',
      }).toString(),
    });
    assert.equal(token.status, 200, JSON.stringify(token.body));
    const auth = { Authorization: 'Bearer ' + token.body.access_token };

    const created = await call('/api/ciphers', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 1, name: '2.nnnn|oooo|pppp', login: { username: '2.uuuu|vvvv|wwww' } }),
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));

    const sync = await call('/api/sync', { headers: auth });
    assert.equal(sync.status, 200, JSON.stringify(sync.body));
    const ciphers = sync.body.ciphers ?? sync.body.Ciphers;
    assert.deepEqual(ciphers.map((item) => item.id ?? item.Id), [created.body.id ?? created.body.Id]);

    for (const table of ['users', 'ciphers', 'devices', 'refresh_tokens']) {
      assert.ok(values.has('eowarden_t_' + table), table + ' was not stored in KV');
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
