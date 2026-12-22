import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import initSqlJs from 'sql.js';
// @ts-expect-error The edge function is plain JavaScript.
import { handleKvBridgeRequest } from '../edge-functions/eowarden-kv.js';
import { chunkChanges, connectKvDatabase, createKvBridgeStore, type TableChanges } from '../src/makers/kv-database';
import { StorageService } from '../src/services/storage';

const SECRET = 'k'.repeat(48);
const require = createRequire(import.meta.url);
const wasmBinary = readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
const loadSqlJs = () => initSqlJs({ wasmBinary });

function memoryKv() {
  const values = new Map<string, string>();
  return {
    values,
    async get(key: string) { return values.get(key) ?? null; },
    async put(key: string, value: string) { values.set(key, value); },
  };
}

function bridge(kv = memoryKv()) {
  const fetchImpl = (request: Request) => handleKvBridgeRequest(request, { NW_KV_SECRET: SECRET }, kv) as Promise<Response>;
  const store = createKvBridgeStore('https://vault.example.com/eowarden-kv', SECRET, fetchImpl);
  return { kv, store, open: () => new StorageService(connectKvDatabase(store, loadSqlJs)) };
}

function user(id: string, email: string) {
  const now = new Date().toISOString();
  return {
    id, email, name: email, masterPasswordHint: null, masterPasswordHash: 'hash', key: '2.a|b|c',
    privateKey: '2.a|b|c', publicKey: 'pub', kdfType: 0, kdfIterations: 600000, securityStamp: 'stamp',
    role: 'admin', status: 'active', verifyDevices: false, totpSecret: null, totpRecoveryCode: null,
    yubikeyKey1: null, yubikeyKey2: null, yubikeyKey3: null, yubikeyKey4: null, yubikeyKey5: null,
    yubikeyNfc: false, apiKey: 'api', createdAt: now, updatedAt: now,
  } as any;
}

function cipher(id: string, userId: string, name: string) {
  const now = new Date().toISOString();
  return {
    id, userId, type: 1, folderId: null, name, notes: null, favorite: false, reprompt: 0, key: null,
    login: { username: '2.u|v|w', password: '2.p|q|r' }, createdAt: now, updatedAt: now,
    archivedAt: null, deletedAt: null,
  } as any;
}

function storedRows(kv: ReturnType<typeof memoryKv>, table: string): Record<string, any> {
  const raw = kv.values.get('eowarden_t_' + table);
  return raw ? JSON.parse(raw).rows : {};
}

test('vault data written in one request is read back by the next one', async () => {
  const { kv, open } = bridge();
  assert.equal(await open().createFirstUser(user('u1', 'a@example.com')), true);
  await open().saveCipher(cipher('c1', 'u1', '2.name|x|y'));

  const reader = open();
  assert.equal((await reader.getUserById('u1'))?.email, 'a@example.com');
  const ciphers = await reader.getAllCiphers('u1');
  assert.deepEqual(ciphers.map((item) => item.id), ['c1']);
  assert.equal(Object.keys(storedRows(kv, 'ciphers')).length, 1);
  assert.equal(await reader.getUserCount(), 1);
});

test('the first-user guard still refuses a second first user', async () => {
  const { open } = bridge();
  assert.equal(await open().createFirstUser(user('u1', 'a@example.com')), true);
  assert.equal(await open().createFirstUser(user('u2', 'b@example.com')), false);
});

test('requests that change different rows of one table do not overwrite each other', async () => {
  const { kv, open } = bridge();
  await open().createFirstUser(user('u1', 'a@example.com'));
  const first = open();
  const second = open();
  // Both requests load the ciphers table before either writes.
  assert.equal((await first.getAllCiphers('u1')).length, 0);
  assert.equal((await second.getAllCiphers('u1')).length, 0);
  await first.saveCipher(cipher('c1', 'u1', '2.one|x|y'));
  await second.saveCipher(cipher('c2', 'u1', '2.two|x|y'));
  assert.deepEqual(Object.keys(storedRows(kv, 'ciphers')).sort(), ['["c1"]', '["c2"]']);
  assert.equal((await open().getAllCiphers('u1')).length, 2);
});

test('deleting a user cascades to rows in other tables', async () => {
  const { kv, open } = bridge();
  await open().createFirstUser(user('u1', 'a@example.com'));
  await open().saveCipher(cipher('c1', 'u1', '2.one|x|y'));
  assert.equal(await open().deleteUserById('u1'), true);
  assert.deepEqual(storedRows(kv, 'users'), {});
  assert.deepEqual(storedRows(kv, 'ciphers'), {});
  assert.equal(await open().getUserCount(), 0);
});

test('a failed batch leaves KV unchanged', async () => {
  const { kv, store } = bridge();
  const db = connectKvDatabase(store, loadSqlJs);
  await db.prepare("INSERT INTO config(key, value) VALUES('a', '1')").run();
  const before = kv.values.get('eowarden_t_config');
  await assert.rejects(db.batch([
    db.prepare("INSERT INTO config(key, value) VALUES('b', '2')"),
    db.prepare("INSERT INTO config(key, value) VALUES('a', 'duplicate')"),
  ]));
  assert.equal(kv.values.get('eowarden_t_config'), before);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM config").first<number>('n'), 1);
});

test('run() reports changed rows like D1', async () => {
  const { store } = bridge();
  const db = connectKvDatabase(store, loadSqlJs);
  await db.prepare("INSERT INTO config(key, value) VALUES('a', '1'), ('b', '2')").run();
  const result = await db.prepare("UPDATE config SET value = ? WHERE key IN ('a', 'b')").bind('3').run();
  assert.equal(result.meta.changes, 2);
  const none = await db.prepare("DELETE FROM config WHERE key = 'missing'").run();
  assert.equal(none.meta.changes, 0);
});

test('large commits are split under the Edge Function body limit', () => {
  const put: TableChanges['put'] = {};
  for (let i = 0; i < 50; i += 1) put[JSON.stringify(['c' + i])] = { id: 'c' + i, data: 'x'.repeat(1000) };
  const chunks = chunkChanges({ ciphers: { put, del: ['["gone"]'] } }, 10_000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(JSON.stringify(chunk).length < 12_000);
  const merged = chunks.flatMap((chunk) => Object.keys(chunk.ciphers?.put ?? {}));
  assert.equal(merged.length, 50);
  assert.deepEqual(chunks.flatMap((chunk) => chunk.ciphers?.del ?? []), ['["gone"]']);
});

test('the bridge rejects unsigned, stale and unconfigured requests', async () => {
  const kv = memoryKv();
  const body = JSON.stringify({ op: 'load', tables: ['users'] });
  const unsigned = new Request('https://vault.example.com/eowarden-kv', {
    method: 'POST', body, headers: { 'X-NW-KV-Timestamp': String(Date.now()), 'X-NW-KV-Signature': '00' },
  });
  assert.equal((await handleKvBridgeRequest(unsigned, { NW_KV_SECRET: SECRET }, kv)).status, 401);

  const stale = new Request('https://vault.example.com/eowarden-kv', {
    method: 'POST', body, headers: { 'X-NW-KV-Timestamp': String(Date.now() - 10 * 60_000), 'X-NW-KV-Signature': '00' },
  });
  assert.equal((await handleKvBridgeRequest(stale, { NW_KV_SECRET: SECRET }, kv)).status, 401);

  const noSecret = new Request('https://vault.example.com/eowarden-kv', { method: 'POST', body });
  assert.equal((await handleKvBridgeRequest(noSecret, {}, kv)).status, 404);

  const store = createKvBridgeStore('https://vault.example.com/eowarden-kv', SECRET,
    (request) => handleKvBridgeRequest(request, { NW_KV_SECRET: SECRET }, undefined));
  await assert.rejects(store.load(['users']), /503/);
});
