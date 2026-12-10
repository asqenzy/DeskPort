import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  fullyParallel: true,
  workers: 3,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4176', locale: 'ru-RU', trace: 'retain-on-failure' },
  webServer: {
    command: 'node relay/server.mjs',
    url: 'http://127.0.0.1:4176/api/health',
    env: { DESKPORT_PORT: '4176' },
    reuseExistingServer: false,
    timeout: 20_000,
  },
  projects: [
    { name: 'desktop-chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'android-chromium', use: { ...devices['Pixel 7'] } },
    { name: 'iphone-webkit', use: { ...devices['iPhone 13'] } },
  ],
});
