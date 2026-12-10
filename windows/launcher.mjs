import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, copyFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelay } from '../relay/server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const settingsPath = join(root, 'deskport.local.json');
const template = join(root, 'windows', 'settings.example.json');

async function openWindowsApp(name, args) {
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
  const app = spawn(executable, args, { stdio: 'ignore', detached: true });
  await once(app, 'spawn');
  app.unref();
}

async function configure() {
  try {
    await copyFile(template, settingsPath, constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  console.log('Файл настроек — ' + settingsPath);
  await openWindowsApp('notepad.exe', [settingsPath]);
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

async function launch() {
  const settings = await localSettings();
  const env = process.env;
  env.DESKPORT_PORT ??= String(settings.port ?? 8787);
  env.DESKPORT_SCREEN_ORIGIN ??= settings.screenOrigin || 'http://127.0.0.1:' + env.DESKPORT_PORT;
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
  const server = await startRelay();
  if (!server.listening) await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  console.log('Откройте ' + url + '\nЧтобы завершить работу DeskPort, нажмите Ctrl+C в этом окне.');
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
