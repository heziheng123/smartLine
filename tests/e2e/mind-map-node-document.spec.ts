import { expect, test } from '@playwright/test';

test('document title and body scroll together with mixed Markdown', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible({ timeout: 30_000 });
  await page.getByTitle('地图工作区').click();
  const canvas = page.getByTestId('mind-map-canvas');
  await canvas.dblclick({ position: { x: 330, y: 240 } });
  await page.getByLabel('新节点文本').fill('长文档');
  await page.getByLabel('新节点文本').press('Enter');
  await page.getByLabel('新节点文本').press('Escape');
  await canvas.click({ position: { x: 330, y: 240 } });
  await page.getByRole('button', { name: '打开文档' }).click();
  const scroll = page.getByTestId('node-document-scroll');
  const title = page.getByRole('heading', { name: '长文档' });
  const titleTop = await title.evaluate((element) => element.getBoundingClientRect().top);
  await title.hover();
  await page.mouse.wheel(0, 500);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await title.evaluate((element) => element.getBoundingClientRect().top)).toBeLessThan(titleTop);
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  const editor = page.getByLabel('节点文档正文');
  await editor.fill('这是一段需要上下滚动的正文。\n\n'.repeat(120));
  await scroll.evaluate((element) => { element.scrollTop = 0; });
  await title.hover();
  await page.mouse.wheel(0, 500);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await scroll.evaluate((element) => { element.scrollTop = 0; });
  const box = await editor.boundingBox();
  if (!box) throw new Error('missing editor bounds');
  await page.mouse.move(box.x + box.width / 2, box.y + 80);
  await page.mouse.wheel(0, 500);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '可视化' }).click();
  const visual = page.getByRole('textbox', { name: '可视化文档编辑器' });
  await scroll.evaluate((element) => { element.scrollTop = 0; });
  const visualBox = await visual.boundingBox();
  if (!visualBox) throw new Error('missing visual editor bounds');
  await page.mouse.move(visualBox.x + visualBox.width / 2, visualBox.y + 80);
  await page.mouse.wheel(0, 500);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '专注写作' }).click();
  await scroll.evaluate((element) => { element.scrollTop = 0; });
  const focusBox = await visual.boundingBox();
  if (!focusBox) throw new Error('missing focus editor bounds');
  await page.mouse.move(focusBox.x + focusBox.width / 2, focusBox.y + 80);
  await page.mouse.wheel(0, 500);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '预览' }).click();
  await scroll.evaluate((element) => { element.scrollTop = 0; });
  const preview = page.getByLabel('文档预览');
  const previewBox = await preview.boundingBox();
  if (!previewBox) throw new Error('missing preview bounds');
  await page.mouse.move(previewBox.x + previewBox.width / 2, previewBox.y + 80);
  await page.mouse.wheel(0, 500);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  const mixed = Array.from({ length: 60 }, (_, index) => `## 第 ${index + 1} 节：阅读与整理\n\n${'这是一段用于检查中文正文行宽、行距与自动换行的长段落。阅读笔记应当能够连续书写，也能在导图节点之间保留清晰的上下文。'.repeat(3)}\n\n- 第一项：概念与定义\n- 第二项：例子与延伸\n\n> 这里是一段引用，用于检查长文档里的层级与留白。\n\n\`\`\`ts\nconst section = ${index + 1};\n\`\`\`\n\n| 主题 | 摘要 |\n| --- | --- |\n| 阅读 | 记录关键想法 |`).join('\n\n');
  await editor.fill(`- [ ] 预览待办\n\n${mixed}`);
  await page.getByRole('button', { name: '预览' }).click();
  await expect(preview.locator('blockquote').first()).toBeVisible();
  await expect(preview.getByRole('checkbox')).toBeDisabled();
  await expect(preview.getByRole('checkbox')).not.toBeChecked();
  await expect(preview.locator('pre').first()).toBeVisible();
  await expect(preview.locator('table').first()).toBeVisible();
  expect(await scroll.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test('node document edits, links, imports, and exports Markdown', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible({ timeout: 30_000 });
  await page.getByTitle('地图工作区').click();
  const canvas = page.getByTestId('mind-map-canvas');
  await expect(canvas).toBeVisible({ timeout: 30_000 });
  await canvas.dblclick({ position: { x: 330, y: 240 } });
  await page.getByLabel('新节点文本').fill('产品构想');
  await page.getByLabel('新节点文本').press('Enter');
  await page.getByLabel('新节点文本').press('Escape');
  await canvas.click({ position: { x: 330, y: 240 } });

  await page.getByRole('button', { name: '打开文档' }).click();
  await expect(page.getByRole('textbox', { name: '可视化文档编辑器' })).toBeVisible();
  await expect(page.getByLabel('节点文档').getByRole('heading', { name: '产品构想' })).toBeVisible();
  await expect(page.getByLabel('节点文档面板')).toHaveCSS('border-radius', '0px');
  if ((page.viewportSize()?.width ?? 0) > 700) {
    const defaultWidth = await page.getByLabel('节点文档面板').evaluate((element) => element.getBoundingClientRect().width);
    expect(defaultWidth).toBeGreaterThanOrEqual(440);
    expect(defaultWidth).toBeLessThanOrEqual(480);
    const canvasBox = await canvas.boundingBox();
    const panelBox = await page.getByLabel('节点文档面板').boundingBox();
    expect((canvasBox?.x ?? 0) + (canvasBox?.width ?? 0)).toBeLessThanOrEqual((panelBox?.x ?? 0) + 2);
  }
  if ((page.viewportSize()?.width ?? 0) > 700) {
    const handle = page.getByRole('separator', { name: '调整文档侧栏宽度' });
    const before = await page.getByLabel('节点文档面板').boundingBox();
    await handle.dragTo(handle, { sourcePosition: { x: 5, y: 100 }, targetPosition: { x: -55, y: 100 }, force: true });
    await expect.poll(async () => (await page.getByLabel('节点文档面板').boundingBox())?.width).toBeGreaterThan((before?.width ?? 0) + 30);
    await handle.focus();
    await page.keyboard.press('ArrowRight');
    expect(Number(await handle.getAttribute('aria-valuenow'))).toBeLessThan(520);
  }
  await expect(page.getByLabel('在文档中查找')).toHaveCount(0);
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  const editor = page.getByLabel('节点文档正文');
  await expect(editor).toBeVisible();
  await page.getByRole('button', { name: '专注写作' }).click();
  await expect(page.getByLabel('节点文档面板')).toHaveCSS('position', 'fixed');
  await expect(page.getByRole('navigation', { name: '应用导航', includeHidden: true })).toBeHidden();
  if ((page.viewportSize()?.width ?? 0) > 700) {
    const focusBox = await page.getByLabel('节点文档面板').boundingBox();
    expect(Math.abs((focusBox?.x ?? 0) + (focusBox?.width ?? 0) / 2 - (page.viewportSize()?.width ?? 0) / 2)).toBeLessThan(3);
  }
  await page.getByRole('button', { name: '退出专注' }).click();
  await editor.fill('# 第一章\n\n这是节点的长篇正文。');
  await editor.blur();
  await page.getByRole('button', { name: '预览' }).click();
  await expect(page.getByLabel('文档预览').getByRole('heading', { name: '第一章' })).toBeVisible();
  await page.getByLabel('更多文档操作').click();
  await page.getByRole('button', { name: '查找与大纲' }).click();
  await page.getByLabel('在文档中查找').fill('正文');
  await expect(page.getByText('1/1')).toBeVisible();
  await page.getByText('文档大纲').click();
  await expect(page.getByRole('button', { name: '第一章' })).toBeVisible();

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByLabel('更多文档操作').click();
  await page.getByRole('button', { name: '导入 .md' }).click();
  await page.getByLabel('导入节点文档').setInputFiles({
    name: 'chapter.md', mimeType: 'text/markdown', buffer: Buffer.from('## 导入章节\n新内容'),
  });
  await expect(editor).toHaveValue('## 导入章节\n新内容');
  await editor.blur();
  await expect.poll(async () => page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    return Object.values(useMindMapStore.getState().document?.nodes ?? {})[0]?.note;
  })).toBe('## 导入章节\n新内容');

  const downloadPromise = page.waitForEvent('download');
  await page.getByLabel('更多文档操作').click();
  await page.getByRole('button', { name: '导出 .md' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('产品构想.md');
  expect(await download.createReadStream().then(async (stream) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  })).toBe('## 导入章节\n新内容');

  expect(await page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    const state = useMindMapStore.getState();
    return state.saveStatus === 'saved' || localStorage.getItem(`mind-map:emergency:${state.document?.id}`) !== null;
  })).toBe(true);
  await page.reload();
  await page.getByTitle('地图工作区').click();
  await expect.poll(async () => page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    return Object.values(useMindMapStore.getState().document?.nodes ?? {})[0]?.note;
  })).toBe('## 导入章节\n新内容');
});

test('visual editing preserves Markdown and saves formatted changes', async ({ page, browserName }) => {
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible({ timeout: 30_000 });
  await page.getByTitle('地图工作区').click();
  const canvas = page.getByTestId('mind-map-canvas');
  await canvas.dblclick({ position: { x: 330, y: 240 } });
  await page.getByLabel('新节点文本').fill('写作节点');
  await page.getByLabel('新节点文本').press('Enter');
  await page.getByLabel('新节点文本').press('Escape');
  await canvas.click({ position: { x: 330, y: 240 } });
  await page.getByRole('button', { name: '打开文档' }).click();
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();

  const markdown = '# 标题\n\n这是正文。';
  await page.getByLabel('节点文档正文').fill(markdown);
  await page.getByRole('button', { name: '可视化' }).click();
  const visual = page.getByRole('textbox', { name: '可视化文档编辑器' });
  await expect(visual.getByRole('heading', { name: '标题' })).toBeVisible();
  await expect(visual.getByText('这是正文。')).toBeVisible();
  await page.getByLabel('更多文档操作').click();
  await page.getByRole('button', { name: '查找与大纲' }).click();
  await page.getByLabel('在文档中查找').fill('正文');
  await page.getByRole('button', { name: '下一个匹配' }).click();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('正文');
  await page.locator('summary').filter({ hasText: '文档大纲' }).click();
  await page.getByRole('button', { name: '标题', exact: true }).click();
  await expect(visual).toBeVisible();
  await page.getByLabel('在文档中查找').fill('');
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  await expect(page.getByLabel('节点文档正文')).toHaveValue(markdown);

  await page.getByRole('button', { name: '可视化' }).click();
  await visual.locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.type('继续');
  await expect(visual.getByText('这是正文。继续')).toBeVisible();
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  await expect(visual.getByText('这是正文。', { exact: true })).toBeVisible();
  await visual.locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.type('继续');
  await expect(visual.locator('p')).toHaveText('这是正文。继续');
  await visual.locator('p').selectText();
  await visual.dispatchEvent('mouseup');
  await expect(page.getByRole('toolbar', { name: '选中文本格式' })).toBeVisible();
  await page.getByRole('toolbar', { name: '文档格式' }).getByRole('button', { name: '粗体' }).click();
  await expect(visual.locator('b, strong')).toHaveText('这是正文。继续');
  await visual.locator('p').click();
  await page.keyboard.press('End');
  const pastedHtml = '<strong>粘贴</strong><a href="https://example.com" title="来源">参考</a><script>alert(1)</script>';
  if (browserName === 'webkit') {
    await visual.evaluate((element, html) => {
      const data = new DataTransfer();
      data.setData('text/html', html);
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    }, pastedHtml);
  } else {
    if (browserName === 'chromium') await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(async (html) => navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob(['粘贴参考'], { type: 'text/plain' }),
    })]), pastedHtml);
    await page.keyboard.press('Control+V');
  }
  await page.getByLabel('更多文档操作').click();
  await page.getByRole('button', { name: '待办', exact: true }).click();
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  const savedSource = await page.getByLabel('节点文档正文').inputValue();
  expect(savedSource).toContain('**粘贴**');
  expect(savedSource).toMatch(/\[参考\]\(https:\/\/example\.com\/? "来源"\)/);
  expect(savedSource).toContain('- [ ] 待办事项');
  expect(savedSource).not.toContain('<script>');
  expect(savedSource).not.toContain('alert(1)');
  await page.getByLabel('节点文档正文').blur();
  await page.reload();
  await page.getByTitle('地图工作区').click();
  await expect.poll(async () => page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    return Object.values(useMindMapStore.getState().document?.nodes ?? {})[0]?.note;
  })).toBe(savedSource);
});

test('visual edits retain lists, code, tables, and links', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible({ timeout: 30_000 });
  await page.getByTitle('地图工作区').click();
  const canvas = page.getByTestId('mind-map-canvas');
  await canvas.dblclick({ position: { x: 330, y: 240 } });
  await page.getByLabel('新节点文本').fill('格式验证');
  await page.getByLabel('新节点文本').press('Enter');
  await page.getByLabel('新节点文本').press('Escape');
  await canvas.click({ position: { x: 330, y: 240 } });
  await page.getByRole('button', { name: '打开文档' }).click();
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  const source = '# 标题\n\n段落 **粗体** 和 [网站](https://example.com)。\n\n- [ ] 任务\n- 项目\n\n```js\nconst x = 1;\n```\n\n| 列A | 列B |\n| --- | --- |\n| 1 | 2 |';
  await page.getByLabel('节点文档正文').fill(source);
  await page.getByRole('button', { name: '可视化' }).click();
  const visual = page.getByRole('textbox', { name: '可视化文档编辑器' });
  await visual.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type('继续');
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  const result = await page.getByLabel('节点文档正文').inputValue();
  expect(result).toContain('**粗体**');
  expect(result).toContain('[网站](https://example.com)');
  expect(result).toContain('- [ ] 任务');
  expect(result).toContain('```js\nconst x = 1;\n```');
  expect(result).toContain('| 列A | 列B |');
  expect(result).toContain('继续');

  await page.getByLabel('节点文档正文').fill('<div>保留原始 HTML</div>');
  await page.getByRole('button', { name: '可视化' }).click();
  await expect(page.getByRole('alert')).toContainText('请使用 Markdown 模式编辑');
  await expect(page.getByLabel('节点文档正文')).toHaveValue('<div>保留原始 HTML</div>');
});

test('visual Markdown conversion retains structural details after an edit', async ({ page }) => {
  await page.goto('/');
  const { output, nestedCount } = await page.evaluate(async () => {
    const [{ renderMindMapMarkdown }, { visualDomToMarkdown }] = await Promise.all([
      import('/src/mindMap/richText.ts'), import('/src/mindMap/canvas/visualMarkdown.ts'),
    ]);
    const source = '# 标题\n\n\\# 字面标题\n\n[参考](https://example.com "资料") ![图](https://example.com/a.png "示意图")\n\n1. 第一项\n   - 子项\n     1. 深层\n2. 第二项\n\n> 引用文字\n\n| 左 | 中 |\n| :--- | :---: |\n| A | B |\n\n```js\nconst x = 1;\n```';
    const element = document.createElement('div');
    element.innerHTML = renderMindMapMarkdown(source);
    element.querySelector('p')?.append('新内容');
    const output = visualDomToMarkdown(element);
    const rerendered = document.createElement('div');
    rerendered.innerHTML = renderMindMapMarkdown(output);
    return { output, nestedCount: rerendered.querySelectorAll('ol > li > ul > li > ol > li').length };
  });
  expect(output).toContain('\\# 字面标题新内容');
  expect(output).toContain('[参考](https://example.com "资料") ![图](https://example.com/a.png "示意图")');
  expect(output).toContain('1. 第一项\n   - 子项\n     1. 深层\n2. 第二项');
  expect(nestedCount).toBe(1);
  expect(output).toContain('> 引用文字');
  expect(output).toContain('| :--- | :---: |');
  expect(output).toContain('```js\nconst x = 1;\n```');
});

test('visual round trip keeps deep mixed lists, code, table alignment and internal links', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const [{ renderMindMapMarkdown }, { visualDomToMarkdown, canVisuallyEditMarkdown }] = await Promise.all([
      import('/src/mindMap/richText.ts'), import('/src/mindMap/canvas/visualMarkdown.ts'),
    ]);
    const target = { id: 'linked', text: '关联节点' };
    const source = '10. 父项\n    - 子项\n      3. 深层\n         - 最深层\n11. 第二项\n\n[[关联节点]]\n\n```typescript\nconst list = [1, 2];\n```\n\n| 左 | 右 |\n| :--- | ---: |\n| A | B |';
    const root = document.createElement('div');
    root.innerHTML = renderMindMapMarkdown(source, [target]);
    root.querySelector('td')?.append('更新');
    const output = visualDomToMarkdown(root);
    const roundTrip = document.createElement('div');
    roundTrip.innerHTML = renderMindMapMarkdown(output, [target]);
    return {
      allowed: canVisuallyEditMarkdown(source, [target]), output,
      nested: roundTrip.querySelectorAll('ol > li > ul > li > ol > li > ul > li').length,
      link: roundTrip.querySelector('a')?.getAttribute('href'),
    };
  });
  expect(result.allowed).toBe(true);
  expect(result.nested).toBe(1);
  expect(result.link).toBe('#mind-map-node:linked');
  expect(result.output).toContain('[[关联节点]]');
  expect(result.output).toContain('```typescript\nconst list = [1, 2];\n```');
  expect(result.output).toContain('| :--- | ---: |');
  expect(result.output).toContain('A更新');
});

test('visual mode refuses syntax it cannot safely round trip', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const { canVisuallyEditMarkdown } = await import('/src/mindMap/canvas/visualMarkdown.ts');
    return {
      unknownLink: canVisuallyEditMarkdown('[[不存在的节点]]'),
      complexFence: canVisuallyEditMarkdown('```js title=app.js\ncode\n```'),
      looseList: canVisuallyEditMarkdown('- 第一段\n\n  第二段'),
      multilineListItem: canVisuallyEditMarkdown('- 第一行\n  第二行'),
      wikiInCode: canVisuallyEditMarkdown('`[[不存在的节点]]`\n\n```text\n[[不存在的节点]]\n```'),
    };
  });
  expect(result).toEqual({ unknownLink: false, complexFence: false, looseList: false, multilineListItem: false, wikiInCode: true });
});

test('visual conversion preserves zero-based ordered lists and trailing code blank lines', async ({ page }) => {
  await page.goto('/');
  const output = await page.evaluate(async () => {
    const [{ renderMindMapMarkdown }, { visualDomToMarkdown }] = await Promise.all([
      import('/src/mindMap/richText.ts'), import('/src/mindMap/canvas/visualMarkdown.ts'),
    ]);
    const root = document.createElement('div');
    root.innerHTML = renderMindMapMarkdown('0. 零\n1. 一\n\n```js\nfirst\n\n\nsecond\n\n```');
    return visualDomToMarkdown(root);
  });
  expect(output).toContain('0. 零\n1. 一');
  expect(output).toContain('```js\nfirst\n\n\nsecond\n\n```');
});

test('wiki links render only in prose and leave code and existing links untouched', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const { renderMindMapMarkdown } = await import('/src/mindMap/richText.ts');
    const root = document.createElement('div');
    root.innerHTML = renderMindMapMarkdown('[[关联节点]] and `[[关联节点]]`\n\n```text\n[[关联节点]]\n```\n\n[existing](https://example.com/[[关联节点]])', [{ id: 'linked', text: '关联节点' }]);
    return {
      linked: root.querySelectorAll('a[href="#mind-map-node:linked"]').length,
      inlineCode: root.querySelector('p code')?.textContent,
      fencedCode: root.querySelector('pre code')?.textContent,
      existing: root.querySelector('a[href^="https://"]')?.getAttribute('href'),
    };
  });
  expect(result).toEqual({ linked: 1, inlineCode: '[[关联节点]]', fencedCode: '[[关联节点]]', existing: 'https://example.com/%5B%5B%E5%85%B3%E8%81%94%E8%8A%82%E7%82%B9%5D%5D' });
});

test('a near-limit draft survives immediate reload and warns on concurrent edits', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible({ timeout: 30_000 });
  await page.getByTitle('地图工作区').click();
  const canvas = page.getByTestId('mind-map-canvas');
  await canvas.dblclick({ position: { x: 330, y: 240 } });
  await page.getByLabel('新节点文本').fill('长文档');
  await page.getByLabel('新节点文本').press('Enter');
  await page.getByLabel('新节点文本').press('Escape');
  await canvas.click({ position: { x: 330, y: 240 } });
  await page.getByRole('button', { name: '打开文档' }).click();
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  const editor = page.getByLabel('节点文档正文');
  const source = '# 长文档\n\n' + '正文内容。'.repeat(32_000);
  await editor.fill(source);
  await editor.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(element.value.length, element.value.length));
  await editor.pressSequentially('末尾');
  await page.reload();
  await page.getByTitle('地图工作区').click();
  await expect.poll(async () => page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    return Object.values(useMindMapStore.getState().document?.nodes ?? {})[0]?.note.length;
  })).toBe(source.length + 2);
  const focusDocumentNode = async () => {
    await page.getByRole('button', { name: '适合画布', exact: true }).click();
    const fittedCanvas = (await canvas.boundingBox())!;
    await canvas.click({ position: { x: fittedCanvas.width / 2, y: fittedCanvas.height / 2 } });
  };
  await focusDocumentNode();
  await page.getByRole('button', { name: '打开文档' }).click();
  expect(await page.getByLabel('节点文档正文').evaluate((element: HTMLTextAreaElement) => [element.value.length, element.value.endsWith('末尾')])).toEqual([source.length + 2, true]);

  await page.getByLabel('节点文档正文').evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(element.value.length, element.value.length));
  await page.getByLabel('节点文档正文').pressSequentially('草稿');
  await page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    const state = useMindMapStore.getState();
    const node = Object.values(state.document?.nodes ?? {})[0];
    state.updateNode(node.id, { note: '另一处修改' });
  });
  await expect(page.getByRole('alert')).toContainText('其他位置发生了更改');
  expect(await page.getByLabel('节点文档正文').evaluate((element: HTMLTextAreaElement) => [element.value.length, element.value.endsWith('末尾草稿')])).toEqual([source.length + 4, true]);
  await expect(page.getByLabel('文档冲突恢复')).toContainText('我的草稿');
  await expect(page.getByLabel('文档冲突恢复')).toContainText('最新版本');
  await page.getByRole('button', { name: '返回节点属性' }).click();
  await page.getByRole('button', { name: '打开文档' }).click();
  await expect(page.getByRole('textbox', { name: '最新版本', exact: true })).toHaveValue('另一处修改');
  expect(await page.getByRole('textbox', { name: '我的草稿', exact: true }).inputValue() === source + '末尾草稿').toBe(true);
  await page.reload();
  await page.getByTitle('地图工作区').click();
  await expect.poll(async () => page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    return Object.values(useMindMapStore.getState().document?.nodes ?? {})[0]?.note === '另一处修改';
  })).toBe(true);
  await focusDocumentNode();
  await page.getByRole('button', { name: '打开文档' }).click();
  expect(await page.getByRole('textbox', { name: '我的草稿', exact: true }).inputValue() === source + '末尾草稿').toBe(true);
  await page.getByRole('button', { name: '保留我的草稿' }).click();
  await expect(page.getByLabel('文档冲突恢复')).toHaveCount(0);
  await expect.poll(async () => page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    return Object.values(useMindMapStore.getState().document?.nodes ?? {})[0]?.note.endsWith('末尾草稿');
  })).toBe(true);
});

test('document links resolve duplicate titles, selection creates a child, and search opens its match', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible({ timeout: 30_000 });
  await page.getByTitle('地图工作区').click();
  const canvas = page.getByTestId('mind-map-canvas');
  await canvas.dblclick({ position: { x: 330, y: 240 } });
  await page.getByLabel('新节点文本').fill('文章');
  await page.getByLabel('新节点文本').press('Enter');
  await page.getByLabel('新节点文本').press('Escape');
  await canvas.click({ position: { x: 330, y: 240 } });
  await page.getByRole('button', { name: '打开文档' }).click();
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  const editor = page.getByLabel('节点文档正文');
  await editor.fill('第一段关键词，以及后续想法');
  await editor.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 3));
  await page.getByLabel('更多文档操作').click();
  await page.getByRole('button', { name: '选中文字创建子节点' }).click();
  const nodes = await page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    return Object.values(useMindMapStore.getState().document?.nodes ?? {}).map((node) => ({ id: node.id, text: node.text }));
  });
  const child = nodes.find((node) => node.text === '第一段');
  expect(child).toBeTruthy();
  await expect(editor).toHaveValue(new RegExp(`#mind-map-node:${child!.id}`));

  await page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    useMindMapStore.getState().createNode({ x: 650, y: 300 }, '第一段');
  });
  await editor.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(element.value.length, element.value.length));
  await page.getByLabel('更多文档操作').click();
  await page.getByRole('button', { name: '节点链接', exact: true }).click();
  await page.getByLabel('搜索链接节点').fill('第一段');
  await expect(page.getByLabel('选择链接节点').getByRole('button', { name: /第一段/ })).toHaveCount(2);
  await page.getByLabel('搜索链接节点').press('ArrowDown');
  await page.getByLabel('搜索链接节点').press('Enter');
  await expect(editor).toHaveValue(/#mind-map-node:/);

  await page.getByRole('button', { name: /搜索或命令/ }).click();
  await page.getByLabel('搜索思维导图').fill('关键词');
  await expect(page.getByRole('option', { name: /文章/ })).toContainText('关键词');
  await page.getByRole('option', { name: /文章/ }).click();
  await expect(editor).toBeFocused();
  expect(await editor.evaluate((element: HTMLTextAreaElement) => element.value.slice(element.selectionStart, element.selectionEnd))).toBe('关键词');
  await page.getByLabel('替换为').fill('主题词');
  await page.getByRole('button', { name: '替换', exact: true }).click();
  await expect(editor).toHaveValue(/主题词/);
});

test('an external edit refreshes an untouched open document', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible({ timeout: 30_000 });
  await page.getByTitle('地图工作区').click();
  const canvas = page.getByTestId('mind-map-canvas');
  await canvas.dblclick({ position: { x: 330, y: 240 } });
  await page.getByLabel('新节点文本').fill('外部更新');
  await page.getByLabel('新节点文本').press('Enter');
  await page.getByLabel('新节点文本').press('Escape');
  await canvas.click({ position: { x: 330, y: 240 } });
  await page.getByRole('button', { name: '打开文档' }).click();
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  await page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    const state = useMindMapStore.getState();
    const node = Object.values(state.document?.nodes ?? {})[0];
    state.updateNode(node.id, { note: '外部写入的新正文' });
  });
  await expect(page.getByLabel('节点文档正文')).toHaveValue('外部写入的新正文');
  await page.getByRole('button', { name: '可视化' }).click();
  await expect(page.getByRole('textbox', { name: '可视化文档编辑器' })).toContainText('外部写入的新正文');
  await page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    const state = useMindMapStore.getState();
    const node = Object.values(state.document?.nodes ?? {})[0];
    state.updateNode(node.id, { note: '再次外部更新' });
  });
  await expect(page.getByRole('textbox', { name: '可视化文档编辑器' })).toContainText('再次外部更新');
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  await page.getByLabel('节点文档正文').fill('我的未保存草稿');
  await page.evaluate(async () => {
    const { useMindMapStore } = await import('/src/mindMap/testing.ts');
    const state = useMindMapStore.getState();
    const node = Object.values(state.document?.nodes ?? {})[0];
    state.updateNode(node.id, { note: '另一处的最新版本' });
  });
  await expect(page.getByLabel('文档冲突恢复')).toBeVisible();
  await page.getByRole('button', { name: '采用最新版本' }).click();
  await expect(page.getByLabel('节点文档正文')).toHaveValue('另一处的最新版本');
});
