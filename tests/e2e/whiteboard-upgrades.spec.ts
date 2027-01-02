import { expect, test, type Page } from '@playwright/test';

async function openWhiteboard(page: Page) {
  await page.goto('/');
  await page.getByTitle('白板', { exact: true }).click();
  await expect(page.getByTestId('whiteboard-canvas').locator('canvas.interactive')).toBeVisible();
}

test('whiteboard library supports templates, thumbnails, search, copying, archiving and trash recovery', async ({ page }) => {
  await openWhiteboard(page);
  await page.getByRole('button', { name: '白板列表', exact: true }).click();
  const library = page.getByRole('dialog', { name: '白板列表' });
  await library.getByRole('button', { name: '模板', exact: true }).click();
  await library.getByRole('button', { name: /流程图/ }).click();
  const name = page.getByLabel('白板名称');
  await expect(name).toHaveValue('流程图');
  await name.fill('产品发布流程');
  await page.getByRole('button', { name: '搜索画布文字' }).click();
  const search = page.getByRole('region', { name: '搜索画布' });
  await search.getByRole('textbox').fill('处理');
  await expect(search.getByRole('status')).toHaveText('找到 1 处文字');
  await search.getByRole('button', { name: '处理', exact: true }).click();
  await search.getByRole('button', { name: '关闭画布搜索' }).click();

  await page.getByRole('button', { name: '保存为模板' }).click();
  const template = page.getByRole('dialog', { name: '保存为模板' });
  await template.getByLabel('模板名称').fill('我的发布模板');
  await template.getByRole('button', { name: '保存', exact: true }).click();
  const savedTemplate = library.getByRole('article', { name: '我的发布模板' });
  await expect(savedTemplate).toBeVisible();
  await savedTemplate.getByRole('button', { name: /我的发布模板/ }).click();
  await expect(name).toHaveValue('我的发布模板');

  await page.getByRole('button', { name: '白板列表', exact: true }).click();
  await library.getByLabel('按名称搜索白板').fill('产品发布');
  const original = library.getByRole('article', { name: '产品发布流程', exact: true });
  await expect(original.locator('img')).toBeVisible();
  await original.getByRole('button', { name: '置顶', exact: true }).click();
  await expect(original.getByRole('button', { name: '取消置顶' })).toBeVisible();
  await original.getByRole('button', { name: '复制白板' }).click();
  await expect(name).toHaveValue('产品发布流程（副本）');

  await page.getByRole('button', { name: '白板列表', exact: true }).click();
  const copy = library.getByRole('article', { name: '产品发布流程（副本）' });
  await copy.getByRole('button', { name: '归档白板' }).click();
  await expect(copy).toHaveCount(0);
  await library.getByRole('button', { name: '归档', exact: true }).click();
  await expect(copy).toBeVisible();
  await copy.getByRole('button', { name: '移到回收站' }).click();
  await library.getByRole('button', { name: '回收站', exact: true }).click();
  await copy.getByRole('button', { name: '恢复白板' }).click();
  await library.getByRole('button', { name: '归档', exact: true }).click();
  await copy.getByRole('button', { name: '取消归档' }).click();
  await library.getByRole('button', { name: '最近使用', exact: true }).click();
  await expect(copy).toBeVisible();
  await expect(library.getByRole('article').first()).toHaveAccessibleName('产品发布流程');
});

test('whiteboard history saves a named checkpoint and restores a separate copy', async ({ page }) => {
  await openWhiteboard(page);
  const name = page.getByLabel('白板名称');
  await name.fill('初版白板');
  await page.getByRole('button', { name: '版本历史' }).click();
  const history = page.getByRole('dialog', { name: '版本历史' });
  await history.getByLabel('版本名称').fill('开工前');
  await history.getByRole('button', { name: '保存当前版本' }).click();
  await expect(history.getByRole('button', { name: /开工前/ })).toBeVisible();
  await history.getByRole('button', { name: '关闭', exact: true }).click();
  await name.fill('编辑后的白板');
  await page.getByRole('button', { name: '版本历史' }).click();
  await history.getByRole('button', { name: /开工前/ }).click();
  await expect(history.locator('canvas').first()).toBeVisible();
  await history.getByRole('button', { name: '恢复为白板副本' }).click();
  await expect(name).toHaveValue('初版白板（恢复副本）');
  await expect(page.getByLabel('打开白板').getByRole('option', { name: '编辑后的白板' })).toHaveCount(1);
});

test('phone canvas dock draws, undoes and reopens the board with saved position', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByTitle('白板', { exact: true }).click();
  await expect(page.getByTestId('whiteboard-mobile-library')).toBeVisible();
  await page.getByRole('button', { name: /空白画布/ }).click();
  const toolbar = page.getByRole('toolbar', { name: '画布工具' });
  const canvas = page.getByTestId('whiteboard-canvas').locator('canvas.interactive');
  await expect(canvas).toBeVisible();
  const id = await page.evaluate(async () => (await import('/src/whiteboard/repository.ts')).getRecentBoardId());
  if (!id) throw new Error('未找到最近打开的白板');
  const shapes = () => page.evaluate(async (boardId) => {
    const { getBoard } = await import('/src/whiteboard/repository.ts');
    return (await getBoard(boardId))?.scene.elements?.filter((item) => !item.isDeleted).length ?? 0;
  }, id);
  const bounds = (await canvas.boundingBox())!;
  await toolbar.getByRole('button', { name: '画笔', exact: true }).click();
  await expect(toolbar.getByRole('button', { name: '画笔', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.move(bounds.x + 140, bounds.y + 170);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 235, bounds.y + 205, { steps: 8 });
  await page.mouse.up();
  await expect.poll(shapes).toBe(1);
  await toolbar.getByRole('button', { name: '撤销', exact: true }).click();
  await expect.poll(shapes).toBe(0);
  await toolbar.getByRole('button', { name: '重做', exact: true }).click();
  await expect.poll(shapes).toBe(1);
  await page.getByRole('button', { name: '形状', exact: true }).click();
  await page.getByRole('dialog', { name: '形状与更多' }).getByRole('button', { name: /抓手/ }).click();
  await page.mouse.move(bounds.x + 150, bounds.y + 260);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 255, bounds.y + 300, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate((boardId) => localStorage.getItem(`smartline-whiteboard-position:local:${boardId}`), id)).not.toBeNull();
  await expect.poll(shapes).toBe(1);
  await page.reload();
  await page.getByTitle('白板', { exact: true }).click();
  await expect(page.getByTestId('whiteboard-mobile-library')).toBeVisible();
  await page.getByRole('article', { name: '白板 1', exact: true }).getByRole('button', { name: '白板 1', exact: true }).click();
  await expect(page.getByRole('toolbar', { name: '画布工具' })).toBeVisible();
  await expect.poll(shapes).toBe(1);
});

test('phone whiteboard library creates, renames, duplicates, archives and restores boards', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByTitle('白板', { exact: true }).click();
  const library = page.getByTestId('whiteboard-mobile-library');
  await expect(library).toBeVisible();
  await library.getByRole('button', { name: /流程图/ }).click();
  await expect(page.getByRole('button', { name: '重命名白板' })).toContainText('流程图');
  await page.getByRole('button', { name: '返回白板库' }).click();
  await expect(library).toBeVisible();
  const created = library.getByRole('article', { name: '流程图', exact: true });
  await expect(created).toBeVisible();

  await created.getByRole('button', { name: '流程图 更多操作' }).click();
  const card = page.getByRole('dialog', { name: '流程图' });
  await card.getByRole('button', { name: /重命名/ }).click();
  const rename = page.getByRole('dialog', { name: '重命名' });
  await rename.getByLabel('白板名称').fill('发布流程');
  await rename.getByRole('button', { name: '保存', exact: true }).click();
  const renamed = library.getByRole('article', { name: '发布流程', exact: true });
  await expect(renamed).toBeVisible();

  await renamed.getByRole('button', { name: '发布流程 更多操作' }).click();
  await page.getByRole('dialog', { name: '发布流程' }).getByRole('button', { name: /复制一份/ }).click();
  await expect(page.getByRole('button', { name: '重命名白板' })).toContainText('发布流程（副本）');
  await page.getByRole('button', { name: '返回白板库' }).click();
  const copy = library.getByRole('article', { name: '发布流程（副本）', exact: true });
  await expect(copy).toBeVisible();

  await copy.getByRole('button', { name: '发布流程（副本） 更多操作' }).click();
  await page.getByRole('dialog', { name: '发布流程（副本）' }).getByRole('button', { name: /归档/ }).click();
  await expect(copy).toHaveCount(0);
  await library.getByRole('button', { name: '归档', exact: true }).click();
  await expect(copy).toBeVisible();
  await copy.getByRole('button', { name: '发布流程（副本） 更多操作' }).click();
  await page.getByRole('dialog', { name: '发布流程（副本）' }).getByRole('button', { name: /移到回收站/ }).click();
  await library.getByRole('button', { name: '回收站', exact: true }).click();
  await expect(copy).toBeVisible();
  await copy.getByRole('button', { name: '发布流程（副本） 更多操作' }).click();
  await page.getByRole('dialog', { name: '发布流程（副本）' }).getByRole('button', { name: /恢复白板/ }).click();
  await library.getByRole('button', { name: '归档', exact: true }).click();
  await expect(copy).toBeVisible();
  await copy.getByRole('button', { name: '发布流程（副本） 更多操作' }).click();
  await page.getByRole('dialog', { name: '发布流程（副本）' }).getByRole('button', { name: /取消归档/ }).click();
  await library.getByRole('button', { name: '最近使用', exact: true }).click();
  await expect(copy).toBeVisible();
});
