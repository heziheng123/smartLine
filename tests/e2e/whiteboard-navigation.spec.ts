import { expect, test, type Page } from '@playwright/test';

function readScene(page: Page, id: string) {
  return page.evaluate((boardId) => new Promise<{ types: string[]; files: number }>((resolve, reject) => {
    const open = indexedDB.open('smart-line-whiteboards');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction('boards').objectStore('boards').get(boardId);
      request.onerror = () => { db.close(); reject(request.error); };
      request.onsuccess = () => {
        db.close();
        const scene = request.result?.scene;
        resolve({
          types: scene?.elements.map((element: { type: string }) => element.type) ?? [],
          files: Object.keys(scene?.files ?? {}).length,
        });
      };
    };
  }), id);
}

test('whiteboard drawings and images survive workspace changes and reload', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'showOpenFilePicker');
  });
  await page.goto('/');
  await page.getByTitle('白板', { exact: true }).click();
  const canvas = page.getByTestId('whiteboard-canvas').locator('canvas.interactive');
  await expect(canvas).toBeVisible();
  const picker = page.getByLabel('打开白板');
  const firstId = await picker.inputValue();
  await page.getByLabel('白板名称').fill('产品草图');

  await page.getByTestId('toolbar-rectangle').locator('..').click();
  const bounds = (await canvas.boundingBox())!;
  await page.mouse.move(bounds.x + 220, bounds.y + 190);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 340, bounds.y + 260, { steps: 8 });
  await page.mouse.up();

  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('toolbar-image').locator('..').click();
  const png = await page.evaluate(() => {
    const image = document.createElement('canvas');
    image.width = image.height = 20;
    const context = image.getContext('2d')!;
    context.fillStyle = 'purple';
    context.fillRect(0, 0, 20, 20);
    return image.toDataURL('image/png').split(',')[1];
  });
  await (await chooser).setFiles({
    name: 'sample.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64'),
  });
  await canvas.click({ position: { x: 380, y: 290 } });
  await expect.poll(() => readScene(page, firstId)).toEqual({ types: ['rectangle', 'image'], files: 1 });

  await page.getByRole('button', { name: '新建白板', exact: true }).click();
  await expect(picker).not.toHaveValue(firstId);
  await expect.poll(async () => readScene(page, await picker.inputValue())).toEqual({ types: [], files: 0 });
  await picker.selectOption(firstId);
  await expect(page.getByLabel('白板名称')).toHaveValue('产品草图');

  await page.getByTitle('日程', { exact: true }).click();
  await expect(page.locator('#view-daily-schedule')).toBeVisible();
  await expect(page.getByTestId('whiteboard-workspace')).toHaveCount(0);
  await page.reload();
  await page.getByTitle('白板', { exact: true }).click();
  await expect(page.getByLabel('白板名称')).toHaveValue('产品草图');
  await expect(canvas).toBeVisible();
  await expect.poll(() => readScene(page, firstId)).toEqual({ types: ['rectangle', 'image'], files: 1 });
});
