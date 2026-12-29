import type { Page } from '@playwright/test';

export async function openLegacyMap(page: Page): Promise<void> {
  await page.getByTitle('白板', { exact: true }).click();
  const legacy = page.getByTestId('mind-map-workspace');
  const button = page.getByRole('button', { name: '旧地图', exact: true });
  await legacy.or(button).filter({ visible: true }).waitFor();
  if (await legacy.isVisible()) return;
  await button.click();
}
