import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

export default defineConfig({
  ...base,
  testIgnore: [],
  testMatch: 'mind-map-node-document.spec.ts',
  workers: 1,
  timeout: 60_000,
  projects: [
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'mobile-webkit', testMatch: 'mind-map-node-document-mobile.spec.ts', use: { ...devices['iPhone 13'] } },
  ],
});
