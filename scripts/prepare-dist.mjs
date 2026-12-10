import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildGuides } from './build-guides.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, 'dist');
const notices = path.join(out, 'notices');
await mkdir(notices, { recursive: true });
await copyFile(path.join(root, 'LICENSE'), path.join(notices, 'DeskPort.txt'));
await copyFile(path.join(root, 'node_modules/ws/LICENSE'), path.join(notices, 'ws.txt'));
const novnc = path.join(root, 'node_modules/@novnc/novnc');
await cp(novnc, path.join(out, 'sources/novnc'), { recursive: true });
await copyFile(path.join(root, 'THIRD_PARTY.md'), path.join(notices, 'index.txt'));

const entries = await readdir(path.join(out, 'assets'), { withFileTypes: true });
const guides = await buildGuides(root, out);
const shell = ['/index.html', '/help.html', '/help.css', '/manifest.webmanifest', '/icon.svg',
  '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png',
  '/guides.css', ...guides,
  ...entries.filter(item => item.isFile()).map(item => '/assets/' + item.name).sort()];
const hash = createHash('sha256');
for (const name of shell) hash.update(name).update(await readFile(path.join(out, name)));
const template = await readFile(new URL('./sw.template.js', import.meta.url), 'utf8');
await writeFile(path.join(out, 'sw.js'), template
  .replace('__CACHE_VERSION__', hash.digest('hex').slice(0, 20))
  .replace('__ASSET_PATHS__', JSON.stringify(shell)));
