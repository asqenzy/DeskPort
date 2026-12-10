import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGuides } from './build-guides.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'dist-site');
await mkdir(output, { recursive: true });

for (const name of ['index.html', 'site.css', 'deskport-phone.png', '.nojekyll']) {
  await copyFile(path.join(root, 'site', name), path.join(output, name));
}
for (const name of ['icon.svg', 'help.css', 'guides.css']) {
  await copyFile(path.join(root, 'public', name), path.join(output, name));
}

await buildGuides(root, output, { publicSite: true });
