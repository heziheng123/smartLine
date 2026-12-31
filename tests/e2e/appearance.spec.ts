import { expect, test, type Page } from '@playwright/test';

const key = 'smartline-appearance-v1';
const appearance = (page: Page) => page.getByRole('navigation', { name: '应用导航' }).getByRole('button', { name: '外观', exact: true });

async function openAppearance(page: Page) {
  await appearance(page).click();
  const dialog = page.getByRole('dialog', { name: '外观', exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('scheme and accent take effect independently and survive reloading', async ({ page }) => {
  await page.goto('/');
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-theme', 'light');
  await expect(root).toHaveAttribute('data-accent', 'indigo');
  const activeNav = page.getByRole('tab', { name: '日程', exact: true });
  const previousSelectionColor = await activeNav.evaluate((element) => getComputedStyle(element).backgroundColor);
  const dialog = await openAppearance(page);
  await dialog.getByRole('radio', { name: '深色', exact: true }).check();
  await dialog.getByRole('radio', { name: '青绿', exact: true }).check();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).toHaveAttribute('data-accent', 'teal');
  await expect(root).toHaveCSS('color-scheme', 'dark');
  expect(await activeNav.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(previousSelectionColor);
  await expect(dialog).toHaveCSS('background-color', 'rgb(31, 34, 42)');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#15171d');
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(appearance(page)).toBeFocused();

  await page.reload();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).toHaveAttribute('data-accent', 'teal');
  await openAppearance(page);
  await expect(dialog.getByRole('radio', { name: '深色', exact: true })).toBeChecked();
  await expect(dialog.getByRole('radio', { name: '青绿', exact: true })).toBeChecked();
  await dialog.getByRole('radio', { name: '雾蓝', exact: true }).check();
  await expect(root).toHaveAttribute('data-accent', 'blue');
  await expect(root).toHaveAttribute('data-theme', 'dark');
});

test('system changes update automatic mode and respect explicit mode', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(({ key }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ mode: 'system', accent: 'blue' }));
  }, { key });
  await page.goto('/');
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveAttribute('data-theme', 'light');
  const dialog = await openAppearance(page);
  await expect(dialog.getByRole('radio', { name: '跟随系统' })).toBeChecked();
  await dialog.getByRole('radio', { name: '浅色', exact: true }).check();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveAttribute('data-theme', 'light');
  await expect(root).toHaveAttribute('data-accent', 'blue');
  await dialog.getByRole('radio', { name: '跟随系统' }).check();
  await expect(root).toHaveAttribute('data-theme', 'dark');
});

test('appearance is reachable in the narrow phone layout', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/');
  await expect(page.locator('.tl-app--phone')).toBeVisible();
  const dialog = await openAppearance(page);
  await dialog.getByRole('radio', { name: '深色', exact: true }).check();
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('.phone-header')).toHaveCSS('background-color', 'rgba(31, 34, 42, 0.95)');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const navigation = page.getByRole('navigation', { name: '应用导航' });
  await navigation.getByRole('tab', { name: '周矩阵', exact: true }).click();
  await expect(page.locator('#view-week-matrix')).toBeVisible();
  await openAppearance(page);
  await expect(dialog.getByRole('radio', { name: '深色', exact: true })).toBeChecked();
});

test('whiteboard controls follow appearance without recoloring or updating the saved scene', async ({ page }) => {
  await page.goto('/');
  await expect(appearance(page)).toBeVisible();
  const boardId = await page.evaluate(async () => {
    const { fromBoardContent, saveBoard, rememberBoard } = await import('/src/whiteboard/repository.ts');
    const id = crypto.randomUUID();
    await saveBoard(fromBoardContent({
      id, title: '外观测试', updatedAt: Date.now(), settings: { viewBackgroundColor: '#f5e8c7' },
      elements: [], files: {}, management: {},
    }));
    rememberBoard(id);
    return id;
  });
  await page.getByRole('tab', { name: '白板', exact: true }).click();
  await expect(page.getByLabel('白板名称')).toHaveValue('外观测试');
  const editor = page.getByTestId('whiteboard-canvas').locator('.excalidraw');
  const toolSurface = () => editor.evaluate((element) => getComputedStyle(element).getPropertyValue('--island-bg-color').trim());
  await expect.poll(toolSurface).toBe('#ffffff');
  const before = await page.evaluate(async (id) => {
    const { getBoard } = await import('/src/whiteboard/repository.ts');
    return getBoard(id);
  }, boardId);
  const dialog = await openAppearance(page);
  await dialog.getByRole('radio', { name: '深色', exact: true }).check();
  await dialog.getByRole('radio', { name: '青绿', exact: true }).check();
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect.poll(toolSurface).toBe('#1f222a');
  await expect(page.getByLabel('白板名称')).toHaveValue('外观测试');
  const after = await page.evaluate(async (id) => {
    const { getBoard } = await import('/src/whiteboard/repository.ts');
    return getBoard(id);
  }, boardId);
  expect(before?.scene.appState?.viewBackgroundColor).toBe('#f5e8c7');
  expect(after).toEqual(before);
});

test('knowledge graph and modal surfaces use the dark workspace palette', async ({ page }) => {
  await page.addInitScript(({ key }) => {
    localStorage.setItem(key, JSON.stringify({ mode: 'dark', accent: 'blue' }));
  }, { key });
  await page.goto('/');
  await page.getByRole('tab', { name: '知识大盘', exact: true }).click();
  await expect(page.locator('.knowledge-graph-view')).toHaveCSS('background-color', 'rgb(31, 34, 42)');
  await page.getByRole('tab', { name: '项目规划', exact: true }).click();
  await page.getByRole('button', { name: '新建项目', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '新建任务', exact: true });
  await expect(modal).toBeVisible();
  await expect(modal).toHaveCSS('background-color', 'rgb(31, 34, 42)');
});
