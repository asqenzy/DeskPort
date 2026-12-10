import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));

async function cleanCopy(t) {
  const cache = join(project, 'node_modules', '.cache');
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(join(cache, 'deskport-launch-'));
  t.after(async () => {
    if (dirname(dir) === cache && /^deskport-launch-\w+$/.test(basename(dir))) {
      await rm(dir, { recursive: true, force: true });
    }
  });
  for (const file of ['windows/launcher.mjs', 'windows/settings.example.json', 'relay/server.mjs',
    'relay/wol.mjs', 'server/screen-bridge.mjs']) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await copyFile(join(project, file), join(dir, file));
  }
  return dir;
}

function run(dir, args = [], overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith('DESKPORT_') && key !== 'NODE_OPTIONS'));
  const child = spawn(process.execPath, ['windows/launcher.mjs', '--no-browser', ...args], {
    cwd: dir, env: { ...env, ...overrides }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (data) => { output += data; });
  }
  const closed = once(child, 'close').then(([code]) => code);
  return {
    closed,
    output: () => output,
    async ready() {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && child.exitCode === null) {
        if (output.includes('reverse_proxy ')) return;
        await delay(25);
      }
      assert.fail('Portable did not start. ' + output);
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}

async function expectExit(process, expectedCode) {
  try {
    const code = await Promise.race([process.closed, delay(4000, 'timeout', { ref: false })]);
    assert.equal(code, expectedCode, process.output());
  } finally { await process.stop(); }
}

test('portable auto-selects around occupied 8787, retains its port, and opens the configured HTTPS origin', { timeout: 20000 }, async (t) => {
  const dir = await cleanCopy(t);
  const blocker = createServer();
  try {
    await once(blocker.listen(8787, '127.0.0.1'), 'listening');
    t.after(() => new Promise((resolve) => blocker.close(resolve)));
  } catch (error) {
    // On a configured workstation this port may belong to another application.
    // It stays untouched and exercises the same bind conflict.
    if (error.code !== 'EADDRINUSE') throw error;
  }
  const first = run(dir);
  let port;
  try {
    await first.ready();
    ({ port } = JSON.parse(await readFile(join(dir, 'deskport-port.local.json'), 'utf8')));
    assert.ok(port > 8787);
    assert.ok(first.output().includes('reverse_proxy 127.0.0.1:' + port));
    assert.ok(first.output().includes('Локальная диагностика — http://127.0.0.1:' + port + '/api/health'));
    assert.equal(first.output().includes('Tailscale'), false);
    assert.ok(first.output().includes('Откройте http://127.0.0.1:' + port + '/'));
    const health = await fetch('http://127.0.0.1:' + port + '/api/health');
    assert.deepEqual(await health.json(), { ok: true });

    const conflict = run(dir);
    await expectExit(conflict, 1);
    assert.ok(conflict.output().includes('Порт ' + port + ' уже занят'));
    assert.equal(JSON.parse(await readFile(join(dir, 'deskport-port.local.json'), 'utf8')).port, port);
  } finally { await first.stop(); }

  const next = run(dir);
  try {
    await next.ready();
    assert.ok(next.output().includes('Откройте http://127.0.0.1:' + port + '/'));
  } finally { await next.stop(); }

  const configure = run(dir, ['--configure']);
  await expectExit(configure, 0);
  const path = join(dir, 'deskport.local.json');
  const settings = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(settings.port, port);
  settings.screenOrigin = 'https://owner.example.test';
  await writeFile(path, JSON.stringify(settings));
  await expectExit(run(dir, ['--configure']), 0);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).screenOrigin, settings.screenOrigin);

  const https = run(dir);
  try {
    await https.ready();
    assert.ok(https.output().includes('Откройте https://owner.example.test/'));
    assert.ok(https.output().includes('reverse_proxy 127.0.0.1:' + port));
    assert.ok(https.output().includes('HTTPS-адрес DeskPort в вашей сети — https://owner.example.test'));
    assert.ok(https.output().includes('Локальная диагностика — http://127.0.0.1:' + port + '/api/health'));
  } finally { await https.stop(); }

  const explicit = run(dir, [], { DESKPORT_PORT: '8787' });
  await expectExit(explicit, 1);
  assert.ok(explicit.output().includes('Порт 8787 уже занят'));
  const unsafe = run(dir, [], { DESKPORT_SCREEN_ORIGIN: 'https://user:xxx@other.example.test/path?a=1' });
  await expectExit(unsafe, 1);
  assert.equal(unsafe.output().includes('Откройте'), false);
  assert.equal(unsafe.output().includes('xxx'), false);
});
