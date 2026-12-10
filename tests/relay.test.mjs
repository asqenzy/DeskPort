import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRelay, parseConfig } from '../relay/server.mjs';
import { createMagicPacket } from '../relay/wol.mjs';

const token = randomBytes(32).toString('base64url');
const device = { id: 'my-pc', mac: '02:11:22:33:44:55', address: '127.0.0.1' };
const bearer = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };

async function start(t, raw = { devices: [device] }, options) {
  const server = createRelay(parseConfig(raw, token), options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

function wake(base, data = { deviceId: device.id }, headers = bearer) {
  return fetch(base + '/api/wake', { method: 'POST', headers, body: JSON.stringify(data) });
}

function rawRequest(base, path, options = {}, chunks = []) {
  return new Promise((resolveResponse, reject) => {
    const req = request({ hostname: '127.0.0.1', port: new URL(base).port, path, ...options }, res => {
      res.resume();
      res.once('end', () => resolveResponse(res.statusCode));
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

test('one authorized request produces one exact 102-byte UDP packet on loopback', async t => {
  const udp = createSocket('udp4');
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  t.after(() => udp.close());
  const base = await start(t, { devices: [{ ...device, port: udp.address().port }] });
  const message = once(udp, 'message', { signal: AbortSignal.timeout(2000) });
  const res = await wake(base);
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true, status: 'sent' });
  const [packet, remote] = await message;
  assert.equal(remote.address, '127.0.0.1');
  assert.equal(packet.length, 102);
  assert.equal(packet.toString('hex'), 'ff'.repeat(6) + '021122334455'.repeat(16));
  const next = await wake(base);
  assert.equal(next.status, 429);
  assert.ok(Number(next.headers.get('retry-after')) >= 1);
});

test('configuration and requests cannot provide arbitrary UDP destinations', async t => {
  assert.throws(() => parseConfig({ devices: [device] }, 'short'));
  for (const address of ['example.com', '8.8.8.8', '0.0.0.0', '239.0.0.1', '::1']) {
    assert.throws(() => parseConfig({ devices: [{ ...device, address }] }, token));
  }
  for (const mac of ['00:00:00:00:00:00', 'FF:FF:FF:FF:FF:FF', '01:22:33:44:55:66', '02-11:22:33:44:55']) {
    assert.throws(() => createMagicPacket(mac));
  }
  assert.equal(createMagicPacket('02-11-22-33-44-55').length, 102);
  assert.throws(() => parseConfig({ devices: [device, device] }, token));
  assert.throws(() => parseConfig({ devices: [device], allowOrigin: 'http://phone.example' }, token));
  let sends = 0;
  const base = await start(t, { devices: [device] }, { sendPacket: async () => { sends++; } });
  assert.equal((await wake(base, { deviceId: device.id }, { 'content-type': 'application/json' })).status, 401);
  assert.equal((await wake(base, { deviceId: device.id }, { ...bearer, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await wake(base, { deviceId: device.id, address: '127.0.0.1' })).status, 400);
  assert.equal((await wake(base, { deviceId: 'other' })).status, 404);
  assert.equal((await wake(base, 'x'.repeat(2050))).status, 413);
  assert.equal(await rawRequest(base, '/api/wake', { method: 'POST', headers: bearer }, ['{broken']), 400);
  assert.equal(await rawRequest(base, '/api/wake', { method: 'POST', headers: bearer }, ['x'.repeat(600), 'y'.repeat(600)]), 413);
  assert.equal(sends, 0);
});

test('no CORS by default; separate origin requires explicit allow-list and matching preflight', async t => {
  const authorized = 'https://desk.example.org';
  const headers = { origin: authorized, 'access-control-request-method': 'POST',
    'access-control-request-headers': 'authorization, content-type' };
  const base = await start(t);
  const denied = await fetch(base + '/api/wake', { method: 'OPTIONS', headers });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  const health = await fetch(base + '/api/health');
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(health.headers.get('cache-control'), 'no-store');
  const separate = await start(t, { devices: [device], allowOrigin: authorized },
    { sendPacket: async () => {} });
  const preflight = await fetch(separate + '/api/wake', { method: 'OPTIONS', headers });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), authorized);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  for (const delta of [{ origin: 'https://desk.example.org.evil.test' }, { 'access-control-request-method': 'PUT' },
    { 'access-control-request-headers': 'x-other' }]) {
    assert.equal((await fetch(separate + '/api/wake', { method: 'OPTIONS', headers: { ...headers, ...delta } })).status, 403);
  }
  assert.equal((await wake(separate, undefined, { ...bearer, origin: 'https://other.example' })).status, 403);
  const allowed = await wake(separate, undefined, { ...bearer, origin: authorized });
  assert.equal(allowed.status, 202);
  assert.equal(allowed.headers.get('access-control-allow-origin'), authorized);
});

test('relay serves health and disables Wake when no devices are configured', async t => {
  assert.equal(parseConfig({}, undefined).tokenHash, null);
  const base = await start(t, {});
  assert.equal((await fetch(base + '/api/health')).status, 200);
  const disabled = await wake(base);
  assert.equal(disabled.status, 503);
  assert.equal((await disabled.json()).error, 'wake_disabled');
});

test('concurrent requests are limited before UDP completes and errors remain retryable after cooldown', async t => {
  let now = 100_000, sends = 0;
  const base = await start(t, { devices: [device], publicOrigin: 'https://desk.example.org' }, {
    now: () => now,
    sendPacket: async () => { sends++; if (sends === 1) throw Error('test'); },
  });
  const first = await Promise.all([wake(base), wake(base), wake(base)]);
  assert.deepEqual(first.map(r => r.status).sort(), [429, 429, 503]);
  assert.equal(sends, 1);
  now += 10_000;
  assert.equal((await wake(base, undefined, { ...bearer, origin: 'https://desk.example.org' })).status, 202);
});

test('repeated bad tokens are throttled without blocking the owner', async t => {
  const base = await start(t, { devices: [device] }, { sendPacket: async () => {} });
  const bad = { ...bearer, authorization: 'Bearer ' + randomBytes(32).toString('base64url') };
  for (let n = 0; n < 30; n++) assert.equal((await wake(base, undefined, bad)).status, 401);
  assert.equal((await wake(base, undefined, bad)).status, 429);
  assert.equal((await wake(base)).status, 202);
});

test('static serving protects paths, checks real symlinks, and gives correct PWA headers', async t => {
  const root = await mkdtemp(fileURLToPath(new URL('./.relay-test-', import.meta.url)));
  t.after(() => rm(root, { force: true, recursive: true }));
  const dist = join(root, 'dist'), assets = join(dist, 'assets'), outside = join(root, 'outside');
  await mkdir(assets, { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'private.txt'), 'outside');
  await symlink(outside, join(dist, 'link'), 'junction');
  const files = [['index.html', '<title>DeskPort</title>'], ['manifest.webmanifest', '{}'],
    ['sw.js', '/* sw */'], ['assets/app-AbCd1234.js', '/* js */']];
  for (const [file, contents] of files) await writeFile(join(dist, file), contents);
  const base = await start(t, {}, { staticRoot: dist });
  const home = await fetch(base + '/');
  assert.match(await home.text(), /DeskPort/);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.equal((await fetch(base + '/manifest.webmanifest')).headers.get('content-type'), 'application/manifest+json');
  assert.equal((await fetch(base + '/sw.js')).headers.get('cache-control'), 'no-cache');
  const asset = await fetch(base + '/assets/app-AbCd1234.js', { method: 'HEAD' });
  assert.match(asset.headers.get('cache-control'), /immutable/);
  assert.equal(await asset.text(), '');
  for (const path of ['/%2e%2e/outside/private.txt', '/link/private.txt', '/%5c..%5cprivate.txt',
    '/.env', '/file%3Astream', '/missing.js', '/%00']) assert.equal(await rawRequest(base, path), 404, path);
  assert.equal(await rawRequest(base, '/%'), 400);
});
