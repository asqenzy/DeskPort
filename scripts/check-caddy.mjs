// Opt-in integration test: npm run build, then node scripts/check-caddy.mjs /path/to/caddy
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket, { createWebSocketStream } from 'ws';
import { syntheticTcpDesktop } from '../e2e/fixtures/rfb.mjs';
import { createRelay, parseConfig } from '../relay/server.mjs';
import { attachScreenBridge } from '../server/screen-bridge.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cache = path.resolve(root, 'node_modules/.cache');
const supplied = process.argv[2] || process.env.CADDY_BIN;
const binary = supplied ? path.resolve(supplied) : 'caddy';
const run = promisify(execFile);
const ip = '127.0.0.1';

async function listen(server) {
  server.listen(0, ip);
  await once(server, 'listening');
  return server.address().port;
}

function closeServer(server) {
  if (!server?.listening) return;
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

function httpsGet(url, ca) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { ca, rejectUnauthorized: true, agent: false }, response => {
      const { authorized } = response.socket;
      const certificate = response.socket.getPeerX509Certificate();
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, authorized, certificate, text: Buffer.concat(chunks).toString() }));
    });
    request.setTimeout(3000, () => request.destroy(new Error('HTTPS response timed out')));
    request.on('error', reject);
  });
}

async function checkRfb(url, origin, ca) {
  const ws = new WebSocket(url, { ca, rejectUnauthorized: true, origin, handshakeTimeout: 4000 });
  const stream = createWebSocketStream(ws);
  const iterator = stream[Symbol.asyncIterator]();
  const timeout = setTimeout(() => stream.destroy(new Error('Timed out waiting for RFB')), 5000);
  let buffer = Buffer.alloc(0);
  async function read(length) {
    while (buffer.length < length) {
      const { value, done } = await iterator.next();
      if (done) throw new Error('RFB closed early');
      buffer = Buffer.concat([buffer, value]);
    }
    const bytes = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return bytes;
  }
  try {
    const version = await read(12);
    assert.equal(version.toString(), 'RFB 003.008\n');
    stream.write(version);
    assert.deepEqual(await read(2), Buffer.from([1, 2]));
    stream.write(Buffer.from([2]));
    assert.equal((await read(16)).length, 16);
  } finally {
    clearTimeout(timeout);
    stream.destroy();
  }
}

function rejectedOrigin(url, ca) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { ca, rejectUnauthorized: true, origin: 'https://other.invalid', handshakeTimeout: 4000 });
    ws.once('unexpected-response', (request, response) => {
      const status = response.statusCode;
      response.resume();
      request.destroy();
      resolve(status);
    });
    ws.once('open', () => { ws.terminate(); reject(new Error('DeskPort accepted a different origin')); });
    ws.on('error', reject);
  });
}

async function main() {
  await mkdir(cache, { recursive: true });
  const scratch = await mkdtemp(path.join(cache, 'deskport-caddy-'));
  let relay, desktop, portReservation, caddy, exited;
  let output = '';
  try {
    // Both platform-specific defaults and the explicit Caddy store stay in the test directory.
    const env = { ...process.env };
    for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR']) {
      env[key] = path.join(scratch, key.toLowerCase());
      await mkdir(env[key], { recursive: true });
    }
    const opts = { cwd: scratch, env, windowsHide: true, timeout: 8000 };
    const { stdout: version } = await run(binary, ['version'], opts);
    const template = await readFile(path.join(root, 'deploy/Caddyfile'), 'utf8');
    assert.match(template, /^\s*skip_install_trust\s*$/m);
    assert.match(template, /^\s*auto_https disable_redirects\s*$/m);
    const storage = path.join(scratch, 'storage');
    portReservation = createServer();
    const port = await listen(portReservation);
    const origin = 'https://' + ip + ':' + port;
    desktop = await syntheticTcpDesktop();
    relay = createRelay(parseConfig({ publicOrigin: origin }, undefined));
    attachScreenBridge(relay, { targetPort: desktop.targetPort, allowedOrigins: [origin] });
    const relayPort = await listen(relay);
    const source = template.replace(/^\s*\{/, '{\n  admin off\n  persist_config off\n  storage file_system {\n    root "' +
      storage.replaceAll('\\', '/') + '"\n  }')
      .replace('https://10.77.0.1 {', origin + ' {')
      .replace('bind 10.77.0.1', 'bind ' + ip)
      .replace('reverse_proxy 127.0.0.1:8787', 'reverse_proxy ' + ip + ':' + relayPort);
    const configFile = path.join(scratch, 'Caddyfile');
    await writeFile(configFile, source);
    const { stdout } = await run(binary, ['adapt', '--config', configFile, '--adapter', 'caddyfile'], opts);
    const config = JSON.parse(stdout);
    assert.equal(config.admin.disabled, true);
    assert.equal(config.storage.root, storage.replaceAll('\\', '/'));
    assert.deepEqual(Object.values(config.apps.http.servers).flatMap(server => server.listen), [ip + ':' + port]);
    const adapted = path.join(scratch, 'caddy.json');
    await writeFile(adapted, stdout);
    await closeServer(portReservation);
    caddy = spawn(binary, ['run', '--config', adapted], { cwd: scratch, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    exited = once(caddy, 'exit');
    for (const pipe of [caddy.stdout, caddy.stderr]) pipe.on('data', data => { output = (output + data).slice(-4096); });
    const rootCert = path.join(storage, 'pki/authorities/local/root.crt');
    const deadline = Date.now() + 15000;
    let ca, health, lastError;
    while (Date.now() < deadline) {
      if (caddy.exitCode !== null || caddy.signalCode) throw new Error('Caddy stopped during startup\n' + output);
      try {
        ca = await readFile(rootCert);
        health = await httpsGet(origin + '/api/health', ca);
        break;
      } catch (error) { lastError = error; await delay(120); }
    }
    if (!health) throw new Error('Caddy did not serve trusted HTTPS: ' + lastError?.message + '\n' + output);
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.text), { ok: true });
    assert.equal(health.authorized, true);
    assert.equal(health.certificate.checkIP(ip), ip);
    const index = await httpsGet(origin + '/', ca);
    assert.equal(index.status, 200, 'Run npm run build first');
    assert.match(index.text, /DeskPort/);
    await assert.rejects(httpsGet(origin + '/api/health', []), { code: /CERT|ISSUER|LEAF/ });
    const screen = origin.replace(/^https:/, 'wss:') + '/screen';
    await checkRfb(screen, origin, ca);
    assert.equal(await rejectedOrigin(screen, ca), 403);
    assert.deepEqual(desktop.errors, []);
    console.log('PASS', version.trim(), '— trusted HTTPS, IP SAN, unknown CA rejected, WSS/RFB challenge, cross-origin upgrade rejected (403).');
  } finally {
    try {
      if (caddy && caddy.exitCode === null && !caddy.signalCode) { caddy.kill(); await exited; }
      await closeServer(portReservation);
      await closeServer(relay);
      await desktop?.close();
    } finally {
      assert.equal(path.dirname(path.resolve(scratch)), cache);
      assert.match(path.basename(scratch), /^deskport-caddy-[a-zA-Z0-9]+$/);
      await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
