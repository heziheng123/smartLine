import { defineConfig, devices } from '@playwright/test';

const executablePath = process.env.SMARTLINE_PLAYWRIGHT_EXECUTABLE;
const chromium = executablePath ? { launchOptions: { executablePath } } : {};

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 2,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    // GitHub-hosted runners use UTC. The application and its seeded study
    // schedule operate in Asia/Shanghai, so keep browser calendar semantics
    // identical locally and in CI.
    timezoneId: 'Asia/Shanghai',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: executablePath ? 'off' : 'retain-on-failure',
  },
  webServer: {
    // dev:e2e = vite --mode e2e：关闭 HMR 与文件监听，避免测试产物或并发编辑
    // 触发整页刷新打断正在运行的用例。
    command: 'npm run dev:e2e -- --host 127.0.0.1 --port 4173',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: { SMARTLINE_E2E: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  },
  projects: [
    { name: 'desktop-chromium', use: { ...devices['Desktop Chrome'], ...chromium } },
    {
      name: 'small-screen',
      // Cover the unchanged tablet workspace. Dedicated phone behavior and the
      // exact 600px non-phone boundary are exercised explicitly in app-shell.
      use: { ...devices['iPhone 13'], viewport: { width: 820, height: 1180 }, browserName: 'chromium', isMobile: false, ...chromium },
    },
  ],
});
