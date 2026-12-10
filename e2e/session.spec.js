import { expect, test } from '@playwright/test';
import { syntheticDesktop } from './fixtures/rfb.mjs';

test('opens a real RFB session, renders pixels, sends input and reconnects after rejected credentials', async ({ page, baseURL }, testInfo) => {
  const desktop = await syntheticDesktop(new URL(baseURL).origin);
  try {
    await page.addInitScript((url) => {
      localStorage.setItem('deskport.profiles.v1', JSON.stringify([{
        id: 'e2e', label: 'Тестовый ПК', url, deviceId: '', relay: '',
      }]));
    }, desktop.url);
    await page.goto('/');
    await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Тестовый ПК' });
    await dialog.getByLabel('Пароль', { exact: true }).fill('incorrect');
    await dialog.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(dialog.getByText('Сервер отклонил вход', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Подключиться снова' }).click();
    await dialog.getByLabel('Пароль', { exact: true }).fill(desktop.password);
    await dialog.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(dialog.getByText('Сеанс активен', { exact: true })).toBeVisible();
    const canvas = dialog.locator('canvas');
    await expect.poll(() => canvas.evaluate((surface) => Array.from(
      surface.getContext('2d').getImageData(5, 5, 1, 1).data,
    ).slice(0, 3))).toEqual(desktop.pixel);
    if (testInfo.project.use.hasTouch) await canvas.tap();
    else await canvas.click();
    await expect.poll(() => desktop.pointer.some((event) => event.buttons & 1)).toBe(true);

    await dialog.getByRole('button', { name: 'Ввод текста' }).click();
    await dialog.getByLabel('Текст для удалённого компьютера').fill('Я');
    await dialog.getByRole('button', { name: 'Ввести на ПК' }).click();
    await dialog.getByRole('button', { name: 'Esc', exact: true }).click();
    await dialog.getByRole('button', { name: 'Ctrl+Alt+Del', exact: true }).click();
    for (const keysym of [0x0100042f, 0xff1b, 0xffe3, 0xffe9, 0xffff]) {
      await expect.poll(() => desktop.keys.some((event) => event.keysym === keysym && event.down)).toBe(true);
    }
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(desktop.password);
    await dialog.getByRole('button', { name: 'Завершить сеанс' }).click();
    await expect(dialog).toHaveCount(0);
    expect(desktop.errors).toEqual([]);
  } finally {
    await page.close();
    await desktop.close();
  }
});
