import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDevice, sendMagicPacket } from './wol.mjs';

const defaultStaticRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const maxBodyBytes = 1024;
const mimeTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json',
  '.ico': 'image/x-icon', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.avif': 'image/avif', '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.wasm': 'application/wasm',
};

function normalizeOrigin(value, allowLocalHttp = false) {
  if (value === undefined) return null;
  const url = new URL(value);
  const loopback = allowLocalHttp && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash
    || url.pathname !== '/' || typeof value !== 'string' || value.replace(/\/$/, '') !== url.origin) {
    throw new Error('В поле origin нужен точный HTTPS origin, например https://desk.example.org.');
  }
  return url.origin;
}

export function parseConfig(raw, token) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('В конфигурации нужен JSON-объект.');
  const entries = raw.devices === undefined ? [] : raw.devices;
  if (!Array.isArray(entries) || entries.length > 128) {
    throw new Error('Требуется список devices длиной до 128 устройств.');
  }
  if (entries.length && (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token))) {
    throw new Error('Задайте DESKPORT_TOKEN: от 32 до 128 символов base64url.');
  }
  const devices = new Map();
  for (const entry of entries) {
    const device = parseDevice(entry);
    if (devices.has(device.id)) throw new Error('Повторяющийся ID устройства.');
    devices.set(device.id, device);
  }
  const port = raw.port ?? 8787;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Некорректный HTTP-порт.');
  return { devices, tokenHash: devices.size ? digest(token) : null, port, allowOrigin: normalizeOrigin(raw.allowOrigin),
    publicOrigin: normalizeOrigin(raw.publicOrigin) };
}

function digest(value) { return createHash('sha256').update(value).digest(); }

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function fail(res, status, error) { json(res, status, { ok: false, error }); }

function checkOrigin(req, config) {
  const origin = req.headers.origin;
  if (!origin || origin === config.allowOrigin || origin === config.publicOrigin) return true;
  // Browsers set this forbidden request header themselves. This also covers a
  // reverse proxy that rewrites Host; authorization is still required on POST.
  if (req.headers['sec-fetch-site'] === 'same-origin') return true;
  try {
    const url = new URL(origin);
    return url.origin === origin && url.host === req.headers.host
      && (url.protocol === 'https:' || url.protocol === 'http:');
  } catch { return false; }
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('error', reject);
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        chunks.length = 0;
        reject(413);
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (size > maxBodyBytes) return;
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(400); }
    });
  });
}

function isWithin(parent, child) {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

async function serveFile(req, res, root, pathname) {
  const name = pathname === '/' ? '/index.html' : pathname;
  if (name.includes('\\') || /[\x00-\x1f:\x7f]/.test(name)
    || name.slice(1).split('/').some(part => !part || part.startsWith('.'))) {
    return fail(res, 404, 'not_found');
  }
  let file, info;
  try {
    const base = await realpath(root);
    file = await realpath(resolve(base, '.' + name));
    if (!isWithin(base, file)) return fail(res, 404, 'not_found');
    info = await stat(file);
    if (!info.isFile()) return fail(res, 404, 'not_found');
  } catch { return fail(res, 404, 'not_found'); }
  const immutable = /^\/assets\/.+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/.test(name);
  res.writeHead(200, {
    'Content-Type': mimeTypes[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  });
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(file), res);
}

export function createRelay(config, { staticRoot = defaultStaticRoot, sendPacket = sendMagicPacket, now = Date.now } = {}) {
  const nextWake = new Map();
  let wakes = [], invalidAttempts = 0, resetInvalid = 0;

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const target = req.url ?? '';
    if (!target.startsWith('/') || target.startsWith('//')) return fail(res, 400, 'bad_path');
    let pathname;
    try { pathname = decodeURIComponent(target.split('?')[0]); }
    catch { return fail(res, 400, 'bad_path'); }
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      return serveFile(req, res, staticRoot, pathname);
    }

    res.setHeader('Vary', 'Origin');
    if (config.allowOrigin && req.headers.origin === config.allowOrigin) {
      res.setHeader('Access-Control-Allow-Origin', config.allowOrigin);
      res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
    }
    if (pathname === '/api/health') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      return json(res, 200, { ok: true });
    }
    if (pathname !== '/api/wake') return fail(res, 404, 'not_found');
    if (req.method === 'OPTIONS') {
      if (!config.allowOrigin || req.headers.origin !== config.allowOrigin) return fail(res, 403, 'origin_denied');
      const requested = (req.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
      if (req.headers['access-control-request-method'] !== 'POST'
        || requested.some(header => !['authorization', 'content-type'].includes(header))) {
        return fail(res, 403, 'preflight_denied');
      }
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600',
        'Vary': 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST, OPTIONS');
    if (!checkOrigin(req, config)) return fail(res, 403, 'origin_denied');
    if (!config.devices.size) return fail(res, 503, 'wake_disabled');
    const stamp = now();
    const match = /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(req.headers.authorization ?? '');
    if (!match || !timingSafeEqual(digest(match[1]), config.tokenHash)) {
      if (stamp >= resetInvalid) { invalidAttempts = 0; resetInvalid = stamp + 60_000; }
      if (++invalidAttempts > 30) return retryLater(res, stamp, resetInvalid);
      res.setHeader('WWW-Authenticate', 'Bearer realm="DeskPort"');
      return fail(res, 401, 'unauthorized');
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return fail(res, 415, 'json_required');
    }
    if (Number(req.headers['content-length']) > maxBodyBytes) {
      res.setHeader('Connection', 'close');
      return fail(res, 413, 'body_too_large');
    }
    let body;
    try { body = await readBody(req); }
    catch (error) {
      if (error === 413) res.setHeader('Connection', 'close');
      return fail(res, error === 413 ? 413 : 400, error === 413 ? 'body_too_large' : 'invalid_json');
    }
    if (!body || typeof body.deviceId !== 'string' || Object.keys(body).length !== 1) return fail(res, 400, 'invalid_device');
    const device = config.devices.get(body.deviceId);
    if (!device) return fail(res, 404, 'unknown_device');
    const sentAt = now();
    const cooldown = nextWake.get(device.id) ?? 0;
    wakes = wakes.filter(time => time + 60_000 > sentAt);
    if (sentAt < cooldown) return retryLater(res, sentAt, cooldown);
    if (wakes.length >= 12) return retryLater(res, sentAt, wakes[0] + 60_000);
    nextWake.set(device.id, sentAt + 10_000);
    wakes.push(sentAt);
    try { await sendPacket(device); }
    catch { return fail(res, 503, 'udp_unavailable'); }
    return json(res, 202, { ok: true, status: 'sent' });
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192, keepAliveTimeout: 5000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, 'internal_error');
      else res.destroy();
    });
  });
  server.maxRequestsPerSocket = 100;
  server.maxConnections = 128;
  return server;
}

function methodNotAllowed(res, allow) {
  res.setHeader('Allow', allow);
  return fail(res, 405, 'method_not_allowed');
}

function retryLater(res, now, next) {
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil((next - now) / 1000))));
  return fail(res, 429, 'rate_limited');
}

export async function startRelay() {
  let raw = {};
  if (process.env.DESKPORT_CONFIG) {
    try { raw = JSON.parse((await readFile(process.env.DESKPORT_CONFIG, 'utf8')).replace(/^\uFEFF/, '')); }
    catch { throw new Error('Не удалось прочитать конфигурацию. Проверьте путь, права и синтаксис JSON.'); }
  }
  if (process.env.DESKPORT_PORT !== undefined) raw.port = Number(process.env.DESKPORT_PORT);
  const config = parseConfig(raw, process.env.DESKPORT_TOKEN);
  const server = createRelay(config);
  if (process.env.DESKPORT_SCREEN_ORIGIN !== undefined) {
    const origin = normalizeOrigin(process.env.DESKPORT_SCREEN_ORIGIN, true);
    config.publicOrigin ??= origin;
    const targetPort = Number(process.env.DESKPORT_VNC_PORT ?? 5900);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error('Некорректный VNC-порт.');
    const { attachScreenBridge } = await import('../server/screen-bridge.mjs');
    attachScreenBridge(server, { targetHost: process.env.DESKPORT_VNC_HOST ?? '127.0.0.1', targetPort, allowedOrigins: [origin] });
  }
  try {
    await once(server.listen(config.port, '127.0.0.1'), 'listening');
  } catch (error) {
    await new Promise(resolveClosed => server.close(resolveClosed));
    throw error;
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startRelay()
    .then(server => console.log('DeskPort слушает 127.0.0.1:' + server.address().port))
    .catch(error => {
      console.error(error.code === 'EADDRINUSE' ? 'Порт DeskPort уже занят. Выберите другой порт или остановите предыдущий экземпляр.' : error.message);
      process.exitCode = 1;
    });
}
