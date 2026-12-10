import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('управляет приложением X11 через x11vnc и штатный шлюз DeskPort', async ({ page }, testInfo) => {
  test.skip(process.env.DESKPORT_REAL_VNC !== '1' || process.platform !== 'linux' ||
    testInfo.project.name !== 'desktop-chromium', 'Требуется изолированное окружение scripts/ci-x11.sh.');
  const { DESKPORT_X11_PASSWORD_FILE: passwordFile, DESKPORT_X11_RESULT: resultFile } = process.env;
  expect(passwordFile, 'Запустите тест с помощью scripts/ci-x11.sh').toBeTruthy();
  expect(resultFile).toBeTruthy();
  const password = (await readFile(passwordFile, 'utf8')).trim();
  await page.goto('/');
  await page.getByRole('button', { name: 'Добавить компьютер' }).click();
  await page.locator('#profile-form [name=label]').fill('Linux X11');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await page.getByRole('button', { name: 'Подключиться' }).click();
  const session = page.getByRole('dialog', { name: 'Linux X11' });
  await session.getByLabel('Пароль', { exact: true }).fill(password);
  await session.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(session.getByText('Сеанс активен', { exact: true })).toBeVisible();
  const canvas = session.locator('canvas');

  async function checkFramebuffer(expected) {
    await expect.poll(() => canvas.evaluate((surface, rgb) => {
      if (surface.width !== 800 || surface.height !== 600) return false;
      const pixel = surface.getContext('2d').getImageData(16, 16, 1, 1).data;
      return rgb.every((channel, index) => Math.abs(pixel[index] - channel) <= 8);
    }, expected)).toBe(true);
  }
  await checkFramebuffer([29, 94, 131]);
  const phrase = 'deskport-' + randomBytes(6).toString('hex');
  await session.getByRole('button', { name: 'Ввод текста' }).click();
  await session.getByLabel('Текст для удалённого компьютера').fill(phrase);
  await session.getByRole('button', { name: 'Ввести на ПК' }).click();
  await session.getByRole('button', { name: 'Enter', exact: true }).click();
  await expect.poll(() => readFile(resultFile, 'utf8')).toBe(phrase);
  await checkFramebuffer([56, 182, 107]);
  await session.getByRole('button', { name: 'Завершить сеанс' }).click();
  await expect(session).toHaveCount(0);
});
