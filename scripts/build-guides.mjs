import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Marked } from 'marked';

// Only distributable examples belong here. A configured host may keep private
// copies of its tunnel settings next to these files.
const templates = [
  'Caddyfile', 'Caddyfile.split', 'Caddyfile.pc', 'wg-hub.conf.example',
  'wg-phone.conf.example', 'wg-pc.conf.example', 'wg-public-hub.conf.example',
  'wg-home-behind-nat.conf.example',
];
const pages = new Map([
  ['docs/free-network.md', ['free-network', 'Своя сеть WireGuard']],
  ['docs/setup.md', ['setup', 'Подключение компьютера']],
  ['relay/README.md', ['relay', 'Домашний узел']],
]);
const targets = new Map([...pages].map(([source, [name]]) => [source, name + '.html']));
for (const name of templates) targets.set('deploy/' + name, name);

function render(source, title, markdown, publicSite) {
  const renderer = new Marked({
    renderer: {
      heading({ text, tokens, depth }) {
        const id = text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-');
        return '<h' + depth + ' id="' + id + '">' + this.parser.parseInline(tokens) + '</h' + depth + '>\n';
      },
    },
    walkTokens(token) {
      if (token.type !== 'link' || /^(https?:|#)/i.test(token.href)) return;
      const [file, fragment] = token.href.split('#');
      const relative = path.posix.join(path.posix.dirname(source), file);
      const target = targets.get(relative);
      if (!target) throw new Error('В руководстве нет локального файла для ' + relative);
      token.href = target + (fragment ? '#' + fragment : '');
    },
  });
  const home = publicSite ? '../' : '/';
  const help = publicSite ? '../#start' : '/help.html';
  const navigation = publicSite ? 'К установке' : 'К настройке';
  const homeLabel = publicSite ? 'Главная DeskPort' : 'Мои компьютеры';
  const assets = publicSite ? '../' : '/';
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · DeskPort</title><link rel="icon" href="${assets}icon.svg"><link rel="stylesheet" href="${assets}help.css"><link rel="stylesheet" href="${assets}guides.css"></head>
<body><a class="skip" href="#content">К содержанию</a>
<header class="bar"><div class="bar-inner"><a class="brand" href="${home}"><img src="${assets}icon.svg" width="34" height="34" alt="">DeskPort</a><a class="back" href="${help}">${navigation}</a></div></header>
<main id="content" class="manual">${renderer.parse(markdown)}<footer><a href="${help}">${navigation}</a><a href="${home}">${homeLabel}</a></footer></main></body></html>`;
}

export async function buildGuides(root, dist, { publicSite = false } = {}) {
  const output = path.join(dist, 'guides');
  await mkdir(output, { recursive: true });
  for (const name of templates) await copyFile(path.join(root, 'deploy', name), path.join(output, name));
  for (const [source, [name, title]] of pages) {
    const markdown = await readFile(path.join(root, source), 'utf8');
    await writeFile(path.join(output, name + '.html'), render(source, title, markdown, publicSite));
  }
  await copyFile(path.join(root, 'docs/free-network.md'), path.join(output, 'free-network.md'));
  return [...targets.values(), 'free-network.md'].map(name => '/guides/' + name);
}
