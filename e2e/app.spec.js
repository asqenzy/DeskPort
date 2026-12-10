import { expect, test } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createRelay, parseConfig } from '../relay/server.mjs';
import { createMagicPacket } from '../relay/wol.mjs';

const storageKey = 'deskport.profiles.v1';

test('открывает локальный экран без профиля и предлагает настройку телефона', async ({ page }) => {
  await page.goto('/');
  const check = page.getByRole('button', { name: 'Проверить этот ПК', exact: true });
  await expect(check).toBeVisible();
  await check.click();
  const session = page.getByRole('dialog', { name: 'Этот компьютер' });
  await expect(session).toBeVisible();
  await session.getByRole('button', { name: 'Завершить сеанс' }).click();
  await expect(check).toBeFocused();
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).toBeNull();
  await expect(page.getByRole('link', { name: 'Настроить на ПК' })).toHaveAttribute('href', '/help.html#local');
  await expect(page.getByRole('link', { name: 'Настроить доступ с телефона' })).toHaveAttribute('href', '/help.html#remote');
  await expect(page.getByRole('link', { name: 'Инструкция по бесплатной настройке' })).toHaveAttribute('href', '/help.html');
});

test('на телефоне по HTTPS предлагает настройку и адрес своего шлюза', async ({ page, request, baseURL }) => {
  // Serve the production bundle at a reserved test hostname without an external DNS request.
  await page.route('https://deskport.invalid/**', async route => {
    const url = new URL(route.request().url());
    const response = await request.get(new URL(url.pathname + url.search, baseURL).href);
    await route.fulfill({ response });
  });
  await page.goto('https://deskport.invalid/');
  await expect(page.getByRole('button', { name: 'Проверить этот ПК' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Настроить подключение' })).toHaveAttribute('href', '/help.html');
  await page.getByRole('button', { name: 'Добавить компьютер' }).click();
  await expect(page.locator('#profile-form [name=url]')).toHaveValue('wss://deskport.invalid/screen');
});

test('сохраняет и редактирует профили, подтверждает удаление и управляет фокусом', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Добавьте первый компьютер' })).toBeVisible();
  await page.getByRole('button', { name: 'Добавить компьютер' }).click();
  const form = page.locator('#profile-form');
  const name = form.locator('[name=label]');
  const endpoint = form.locator('[name=url]');
  const save = form.getByRole('button', { name: 'Сохранить' });
  await expect(name).toBeFocused();
  await expect(endpoint).toHaveValue(/^ws:\/\/127\.0\.0\.1:\d+\/screen$/);
  await name.fill('Мой компьютер');
  await endpoint.fill('wss://private.example.test/screen?ticket=temporary-secret');
  await save.click();
  await expect(endpoint).toHaveAttribute('aria-invalid', 'true');
  await expect(endpoint).toBeFocused();
  await expect(form.getByRole('alert')).toBeVisible();
  await endpoint.fill('https://private.example.test/');
  await save.click();
  await expect(page.getByRole('button', { name: 'Подключиться' })).toBeFocused();
  await page.getByRole('button', { name: 'Настроить профиль «Мой компьютер»' }).click();
  await name.fill('Рабочая станция');
  await save.click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Рабочая станция' })).toBeVisible();
  await page.getByRole('button', { name: 'Добавить компьютер' }).click();
  await name.fill('Ноутбук');
  await save.click();
  await expect(page.locator('.device-card')).toHaveCount(2);
  const edit = page.getByRole('button', { name: 'Настроить профиль «Ноутбук»' });
  await edit.click();
  await form.getByRole('button', { name: 'Удалить' }).click();
  const confirm = page.getByRole('dialog', { name: 'Удалить профиль?' });
  await expect(confirm.getByRole('button', { name: 'Отмена' })).toBeFocused();
  await confirm.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.locator('.device-card')).toHaveCount(2);
  await edit.click();
  await form.getByRole('button', { name: 'Удалить' }).click();
  await confirm.getByRole('button', { name: 'Удалить профиль', exact: true }).click();
  await expect(page.locator('.device-card')).toHaveCount(1);
  const stored = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), storageKey);
  expect(stored.map(item => item.label)).toEqual(['Рабочая станция']);
  expect(stored[0].url).toBe('wss://private.example.test/screen');
  expect(Object.keys(stored[0]).sort()).toEqual(['deviceId', 'id', 'label', 'relay', 'url']);
  expect(JSON.stringify(stored)).not.toContain('temporary-secret');
});

test('показывает ответ сервера пробуждения и забывает токен при закрытии', async ({ page }) => {
  const receiver = createSocket('udp4');
  receiver.bind(0, '127.0.0.1');
  await once(receiver, 'listening');
  const secret = randomBytes(32).toString('base64url');
  const device = { id: 'desk', mac: '02:11:22:33:44:55', address: '127.0.0.1', port: receiver.address().port };
  const relay = createRelay(parseConfig({ devices: [device] }, secret));
  try {
    relay.listen(0, '127.0.0.1');
    await once(relay, 'listening');
    const packets = [];
    receiver.on('message', data => packets.push(data));
    await page.addInitScript(key => localStorage.setItem(key, JSON.stringify([{
      id: 'awake', label: 'Домашний ПК', url: 'wss://pc.example.test/screen', deviceId: 'desk', relay: '',
    }])), storageKey);
    await page.goto('http://127.0.0.1:' + relay.address().port);
    await page.getByRole('button', { name: 'Разбудить', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Разбудить компьютер' });
    const token = dialog.locator('[name=token]');
    const send = dialog.getByRole('button', { name: 'Разбудить', exact: true });
    await token.fill('wrong-test-token');
    await send.click();
    await expect(dialog.getByRole('alert')).toContainText('отклонил токен');
    expect(packets).toHaveLength(0);
    await token.fill(secret);
    await send.click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('status')).toContainText('Пакет пробуждения');
    await expect.poll(() => packets.length).toBe(1);
    expect(packets[0]).toEqual(createMagicPacket(device.mac));
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(secret);
    await page.getByRole('button', { name: 'Разбудить', exact: true }).click();
    await expect(token).toHaveValue('');
  } finally {
    receiver.close();
    await new Promise(resolve => { relay.close(resolve); relay.closeAllConnections(); });
  }
});

test('предотвращает перезапись изменений профиля из другой вкладки', async ({ page, context }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Добавить компьютер' }).click();
  await page.locator('#profile-form [name=label]').fill('Общий ПК');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  const second = await context.newPage();
  await second.goto('/');
  const edit = { name: 'Настроить профиль «Общий ПК»' };
  await page.getByRole('button', edit).click();
  await second.getByRole('button', edit).click();
  await second.locator('#profile-form [name=label]').fill('Сохранено в другой вкладке');
  await second.getByRole('button', { name: 'Сохранить' }).click();
  await page.locator('#profile-form [name=label]').fill('Старая версия');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.locator('#profile-error')).toContainText('изменился в другой вкладке');
  await page.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.getByRole('heading', { name: 'Сохранено в другой вкладке' })).toBeVisible();
});

test('устанавливаемая оболочка открывает профили офлайн и не кэширует API или токены', async ({ page, context, request }) => {
  await page.goto('/');
  const manifestHref = await page.locator('link[rel=manifest]').getAttribute('href');
  const manifestResponse = await request.get(manifestHref);
  expect(manifestResponse.ok()).toBe(true);
  const manifest = await manifestResponse.json();
  expect(manifest.display).toBe('standalone');
  expect(manifest.start_url).toBe('/');
  for (const size of ['192x192', '512x512']) {
    const entry = manifest.icons.find(icon => icon.sizes === size);
    expect(entry).toBeTruthy();
    const image = await request.get(entry.src);
    expect(image.ok()).toBe(true);
    expect(image.headers()['content-type']).toContain('image/png');
  }
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  if (!await page.evaluate(() => Boolean(navigator.serviceWorker.controller))) await page.reload();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.getByRole('button', { name: 'Добавить компьютер' }).click();
  await page.locator('#profile-form [name=label]').fill('Офлайн-профиль');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await page.evaluate(async () => {
    await fetch('/api/health');
    await fetch('/api/wake', {
      method: 'POST', headers: { Authorization: 'Bearer intentionally-invalid', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'e2e-no-such-host' }),
    });
    await fetch('/index.html?private=not-for-cache');
  });
  const cachePaths = await page.evaluate(async () => {
    const paths = [];
    for (const key of await caches.keys()) {
      const cache = await caches.open(key);
      for (const request of await cache.keys()) {
        paths.push({ url: request.url, authorization: request.headers.has('authorization') });
      }
    }
    return paths;
  });
  expect(cachePaths.length).toBeGreaterThan(1);
  for (const entry of cachePaths) {
    const url = new URL(entry.url);
    expect(url.search).toBe('');
    expect(url.pathname).not.toMatch(/^\/(api(?:\/|$)|screen(?:\/|$))/);
    expect(entry.authorization).toBe(false);
  }
  await context.setOffline(true);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Офлайн-профиль' })).toBeVisible();
    await expect(page.locator('#offline')).toBeVisible();
    const apiAvailable = await page.evaluate(() => fetch('/api/health').then(r => r.ok, () => false));
    expect(apiAvailable).toBe(false);
  } finally { await context.setOffline(false); }
});

test('вмещает рабочий экран и форму на узком телефоне', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/');
  const overflow = () => document.documentElement.scrollWidth > window.innerWidth;
  expect(await page.evaluate(overflow)).toBe(false);
  await page.getByRole('button', { name: 'Добавить компьютер' }).click();
  await page.locator('#wake-options summary').click();
  const dialog = page.getByRole('dialog', { name: 'Добавить компьютер' });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const button of await dialog.getByRole('button').all()) {
    const rect = await button.boundingBox();
    expect(rect.width).toBeGreaterThanOrEqual(44);
    expect(rect.height).toBeGreaterThanOrEqual(44);
  }
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.getByRole('button', { name: 'Добавить компьютер' })).toBeFocused();
});
