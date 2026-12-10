import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelay } from '../relay/server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const settingsPath = join(root, 'deskport.local.json');
const portPath = join(root, 'deskport-port.local.json');
const template = join(root, 'windows', 'settings.example.json');
const firstPort = 8787;

async function openWindowsApp(name, args) {
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
  const app = spawn(executable, args, { stdio: 'ignore', detached: true });
  await once(app, 'spawn');
  app.unref();
}

async function configure() {
  try {
    await readFile(settingsPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const config = JSON.parse(await readFile(template, 'utf8'));
    config.port = await savedPort();
    try {
      await writeFile(settingsPath, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
    } catch (creationError) {
      if (creationError.code !== 'EEXIST') throw creationError;
    }
  }
  console.log('Файл настроек — ' + settingsPath);
  if (!process.argv.includes('--no-browser')) await openWindowsApp('notepad.exe', [settingsPath]);
}

async function savedPort() {
  let contents;
  for (let retry = 0; retry < 4; retry++) {
    try {
      contents = await readFile(portPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error('Не удалось прочитать deskport-port.local.json.');
    }
    // Another first launch can have created the file a moment before writing.
    if (contents.length) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  try {
    const { port } = JSON.parse(contents.replace(/^\uFEFF/, ''));
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  } catch { /* use the same actionable message for invalid saved data */ }
  throw new Error('Проверьте номер порта в deskport-port.local.json или задайте DESKPORT_PORT.');
}

async function localSettings() {
  let contents;
  try {
    contents = await readFile(settingsPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Не удалось прочитать deskport.local.json.');
  }
  try {
    const config = JSON.parse(contents.replace(/^\uFEFF/, ''));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
    return config;
  } catch {
    throw new Error('Проверьте синтаксис deskport.local.json.');
  }
}

async function bind(port, screenOrigin) {
  const number = Number(port);
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('Порт должен быть целым числом от 1 до 65535.');
  process.env.DESKPORT_PORT = String(number);
  process.env.DESKPORT_SCREEN_ORIGIN = screenOrigin || new URL('http://127.0.0.1:' + number).origin;
  return startRelay();
}

async function bindFixed(port, screenOrigin) {
  try {
    return await bind(port, screenOrigin);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error('Порт ' + port + ' уже занят. Проверьте, открыт ли DeskPort. Чтобы выбрать другой постоянный порт, задайте port через Configure DeskPort.cmd или измените DESKPORT_PORT.');
  }
}

async function bindFirstFree(screenOrigin) {
  for (let port = firstPort; port <= 65535; port++) {
    let server;
    try {
      server = await bind(port, screenOrigin);
    } catch (error) {
      if (error.code === 'EADDRINUSE') continue;
      throw error;
    }
    try {
      await writeFile(portPath, JSON.stringify({ port }) + '\n', { flag: 'wx' });
      return server;
    } catch (error) {
      await new Promise((done) => server.close(done));
      if (error.code === 'EEXIST') return bindFixed(await savedPort(), screenOrigin);
      throw new Error('Не удалось сохранить выбранный порт. Переместите DeskPort в доступную для записи папку или задайте DESKPORT_PORT.');
    }
  }
  throw new Error('Не удалось найти свободный локальный порт. Укажите port через Configure DeskPort.cmd.');
}

async function launch() {
  const settings = await localSettings();
  const env = process.env;
  const requestedPort = env.DESKPORT_PORT ?? settings.port ?? await savedPort();
  const screenOrigin = env.DESKPORT_SCREEN_ORIGIN ?? settings.screenOrigin;
  env.DESKPORT_VNC_HOST ??= settings.vncHost || '127.0.0.1';
  env.DESKPORT_VNC_PORT ??= String(settings.vncPort ?? 5900);
  if (!env.DESKPORT_CONFIG && settings.relayConfig) env.DESKPORT_CONFIG = resolve(root, settings.relayConfig);
  if (!env.DESKPORT_TOKEN && settings.wakeTokenFile) {
    try {
      env.DESKPORT_TOKEN = (await readFile(resolve(root, settings.wakeTokenFile), 'utf8')).trim();
    } catch {
      throw new Error('Не удалось прочитать файл токена, указанный в wakeTokenFile.');
    }
  }
  const server = requestedPort === null ? await bindFirstFree(screenOrigin) : await bindFixed(requestedPort, screenOrigin);
  const upstream = '127.0.0.1:' + server.address().port;
  const localUrl = 'http://' + upstream;
  // startRelay validates the exact origin before it starts listening.
  const configuredOrigin = new URL(env.DESKPORT_SCREEN_ORIGIN);
  const url = (configuredOrigin.protocol === 'https:' ? configuredOrigin.origin : localUrl) + '/';
  console.log('Откройте ' + url);
  console.log('Локальная диагностика — ' + localUrl + '/api/health');
  if (configuredOrigin.protocol === 'https:') {
    console.log('HTTPS-адрес DeskPort в вашей сети — ' + configuredOrigin.origin);
  }
  console.log('Строка для Caddy на этом компьютере — reverse_proxy ' + upstream);
  console.log('Настройка доступа через WireGuard — docs/free-network.md');
  console.log('Чтобы завершить работу DeskPort, нажмите Ctrl+C в этом окне.');
  if (!process.argv.includes('--no-browser')) {
    try {
      await openWindowsApp('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
    } catch {
      console.log('Откройте указанный адрес в браузере вручную.');
    }
  }
}

try {
  if (process.argv.includes('--configure')) await configure();
  else await launch();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
