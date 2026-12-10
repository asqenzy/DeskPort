import { expect, test } from '@playwright/test';

test('руководства, якоря и сетевые шаблоны доступны в установленном приложении', async ({ page, context }) => {
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await context.setOffline(true);
  try {
    await page.goto('/help.html#remote');
    await page.getByRole('link', { name: /Инструкция и конфигурации WireGuard и Caddy/ }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Своя сеть WireGuard для DeskPort');
    const broken = await page.evaluate(async () => {
      const failures = [];
      for (const name of ['free-network', 'setup', 'relay']) {
        const base = new URL('/guides/' + name + '.html', location.href);
        const response = await fetch(base);
        if (!response.ok) { failures.push(base.pathname); continue; }
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        for (const link of doc.querySelectorAll('a[href]')) {
          const target = new URL(link.getAttribute('href'), base);
          if (target.origin !== location.origin) continue;
          const dest = await fetch(target);
          if (!dest.ok) { failures.push(target.pathname); continue; }
          if (target.hash) {
            const html = new DOMParser().parseFromString(await dest.text(), 'text/html');
            if (!html.getElementById(decodeURIComponent(target.hash.slice(1)))) failures.push(target.pathname + target.hash);
          }
        }
      }
      return failures;
    });
    expect(broken).toEqual([]);
    await expect(page.getByRole('link', { name: /Caddyfile/ }).first()).toBeVisible();
    const config = await page.evaluate(() => fetch('/guides/Caddyfile').then(r => r.text()));
    expect(config).toContain('tls internal');
  } finally {
    await context.setOffline(false);
  }
});
