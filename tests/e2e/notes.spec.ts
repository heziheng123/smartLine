import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { strFromU8, unzipSync } from 'fflate';
import * as Y from 'yjs';
import type { NoteDocument, Notebook } from '/src/notes/noteStore';

declare global {
  interface Window {
    noteTest?: { notebook: Notebook; release: () => void; document?: NoteDocument };
  }
}

async function openNotes(page: Page) {
  await page.getByRole('tab', { name: '笔记', exact: true }).click();
  await expect(page.getByRole('region', { name: '笔记工作区' })).toBeVisible();
}

test('indexes Chinese text, restores a version, and exports a note with its attachment', async ({ page }) => {
  await page.goto('/');
  await openNotes(page);
  await page.locator('#view-notes input[type=file]').first().setInputFiles({
    name: '记录.md', mimeType: 'text/markdown', buffer: Buffer.from('# 记录\n\n这里有全文关键词。'),
  });
  const body = page.getByLabel('Markdown 正文');
  await expect(body).toBeVisible();
  await page.getByRole('button', { name: '版本历史', exact: true }).click();
  await page.getByRole('button', { name: '保存当前版本', exact: true }).click();
  await page.getByRole('region', { name: '版本历史' }).getByRole('button', { name: '关闭' }).click();
  await body.click();
  await body.press('Control+End');
  await page.keyboard.insertText('\n临时修改');
  await page.getByRole('button', { name: '版本历史', exact: true }).click();
  await page.getByRole('button', { name: '恢复此版本' }).click();
  await expect(body).not.toContainText('临时修改');
  await page.getByRole('region', { name: '版本历史' }).getByRole('button', { name: '关闭' }).click();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=', 'base64');
  await body.evaluate((element, bytes) => {
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([new Uint8Array(bytes)], '截图.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
  }, [...png]);
  await page.getByRole('button', { name: '阅读', exact: true }).click();
  await expect(page.getByRole('img', { name: '截图.png' })).toHaveAttribute('src', /^blob:/);
  await page.getByRole('textbox', { name: '搜索笔记标题' }).fill('全文关键词');
  await expect(page.locator('.notes-search-snippet')).toContainText('全文关键词');
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('button', { name: '导出笔记库' }).click(),
  ]);
  const archive = unzipSync(new Uint8Array(await readFile((await download.path())!)));
  const markdown = strFromU8(archive['记录.md']);
  const asset = Object.keys(archive).find(path => path.startsWith('attachments/'))!;
  expect(markdown).toContain(asset);
  expect(Buffer.from(archive[asset])).toEqual(png);
});

test('renders formulas and Mermaid beside Markdown source', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto('/');
  await openNotes(page);
  await page.locator('#view-notes input[type=file]').first().setInputFiles({
    name: '排版.md', mimeType: 'text/markdown',
    buffer: Buffer.from('# 排版\n\n公式 $x^2$\n\n> [!NOTE] 提醒\n> 这里有提示。\n\n```mermaid\ngraph TD\n  A[准备] --> B[完成]\n```\n'),
  });
  await page.getByRole('button', { name: '双栏', exact: true }).click();
  await expect(page.getByLabel('Markdown 正文')).toBeVisible();
  await expect(page.locator('.notes-reading .katex')).toBeVisible();
  await expect(page.locator('.notes-reading [data-callout="note"]')).toHaveAttribute('data-callout-title', '提醒');
  await page.getByRole('button', { name: '渲染 Mermaid 图表' }).click();
  await expect(page.locator('.notes-diagram svg')).toBeVisible({ timeout: 15000 });
});

test('updates links on rename, jumps to a heading, and edits table cells', async ({ page }) => {
  await page.goto('/');
  await openNotes(page);
  await page.locator('#view-notes input[type=file]').first().setInputFiles([
    { name: '索引.md', mimeType: 'text/markdown', buffer: Buffer.from('查看 [[旧资料#章节|章节入口]]。另有 [[断开的链接]]。') },
    { name: '旧资料.md', mimeType: 'text/markdown', buffer: Buffer.from('# 开头\n\n## 章节\n\n正文。') },
  ]);
  const title = page.getByRole('textbox', { name: '笔记标题', exact: true });
  await expect(title).toHaveValue('旧资料');
  await title.fill('新资料');
  await title.press('Enter');
  await expect(page.getByRole('button', { name: '新资料', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '索引', exact: true }).click();
  await page.getByRole('button', { name: '源码', exact: true }).click();
  const body = page.getByLabel('Markdown 正文');
  await expect(body).toContainText('[[新资料#章节|章节入口]]');
  await page.getByRole('button', { name: '阅读', exact: true }).click();
  await page.getByRole('button', { name: '断开的链接', exact: true }).click();
  await page.getByRole('button', { name: '修复链接', exact: true }).click();
  await page.getByRole('dialog', { name: '快速打开笔记' }).getByRole('button', { name: '新资料', exact: true }).click();
  await expect(page.getByRole('article', { name: 'Markdown 阅读' }).getByRole('button', { name: '新资料', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '章节入口' }).click();
  await expect(title).toHaveValue('新资料');
  await page.getByRole('button', { name: '表格和代码工具' }).click();
  await page.getByRole('button', { name: '插入表格' }).click();
  await body.press('Tab');
  await page.getByRole('button', { name: '增加一列' }).click();
  await expect(body).toContainText('| 列 1 | 列 2 |  |');
});

test('edits Markdown, switches preview, and restores the exact source after reload', async ({ page }) => {
  await page.goto('/');
  await openNotes(page);
  await page.getByRole('complementary', { name: '笔记列表' }).getByRole('button', { name: '新建笔记' }).click();
  const title = page.getByRole('textbox', { name: '笔记标题', exact: true });
  await title.fill('写作测试');
  await title.press('Enter');
  const body = page.getByLabel('Markdown 正文');
  await page.getByRole('button', { name: '源码', exact: true }).click();
  await body.click();
  const source = '# 标题\n\n这一句有 **加粗**。\n\n- [x] 检查\n\n正文结尾';
  await page.keyboard.insertText(source);
  await page.getByRole('button', { name: '实时预览', exact: true }).click();
  await expect(page.locator('.notes-cm-h1')).toHaveText('标题');
  await page.getByRole('checkbox', { name: '标记为未完成' }).click();
  await page.getByRole('checkbox', { name: '标记为已完成' }).click();
  await page.getByRole('button', { name: '阅读', exact: true }).click();
  await expect(page.getByRole('heading', { name: '标题' })).toBeVisible();
  await expect(page.getByRole('checkbox')).toBeChecked();
  await page.reload();
  await openNotes(page);
  await page.getByRole('button', { name: '写作测试', exact: true }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '导出 Markdown' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('写作测试.md');
  const path = await download.path();
  expect(path && await readFile(path, 'utf8')).toBe(source);
});

test('inserts and continues Markdown task items in live preview', async ({ page }) => {
  await page.goto('/');
  await openNotes(page);
  await page.getByRole('complementary', { name: '笔记列表' }).getByRole('button', { name: '新建笔记' }).click();
  const body = page.getByLabel('Markdown 正文');
  await expect(body).toBeVisible();
  await page.getByRole('button', { name: '插入待办事项' }).click();
  await expect(body).toBeFocused();
  await page.keyboard.insertText('整理笔记');
  await expect(body.getByRole('checkbox', { name: '标记为已完成' })).toHaveCount(1);
  await body.press('Enter');
  await page.keyboard.insertText('发送给同事');
  await expect(body.getByRole('checkbox', { name: '标记为已完成' })).toHaveCount(2);
  await body.getByRole('checkbox', { name: '标记为已完成' }).first().click();
  const completed = body.locator('.notes-task-completed');
  await expect(completed).toHaveText('整理笔记');
  await expect(completed).toHaveCSS('text-decoration-line', 'line-through');
  await body.getByRole('checkbox', { name: '标记为未完成' }).click();
  await expect(completed).toHaveCount(0);
  await body.getByRole('checkbox', { name: '标记为已完成' }).first().click();
  await page.getByRole('button', { name: '阅读', exact: true }).click();
  const reading = page.getByRole('article', { name: 'Markdown 阅读' });
  await expect(reading.locator('.notes-task-completed').filter({ hasText: '整理笔记' })).toHaveCSS('text-decoration-line', 'line-through');
  await expect(reading.getByText('发送给同事')).toHaveCSS('text-decoration-line', 'none');
  await page.getByRole('button', { name: '源码', exact: true }).click();
  await expect(body.locator('.cm-line')).toHaveText(['- [x] 整理笔记', '- [ ] 发送给同事']);
});

test('phone layout imports notes, renders formulas, follows a wiki link, and restores a trashed note', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await openNotes(page);
  await page.locator('#view-notes input[type=file]').setInputFiles([
    { name: '索引.md', mimeType: 'text/markdown', buffer: Buffer.from('跳到 [[目标|另一篇]]。\n\n$a^2+b^2=c^2$') },
    { name: '目标.md', mimeType: 'text/markdown', buffer: Buffer.from('# 中文笔记') },
  ]);
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('目标');
  await page.getByRole('button', { name: '返回笔记列表' }).click();
  // 手机端列表卡片带正文摘要，且文档打开时隐藏全局底部导航
  await expect(page.locator('.notes-m-library')).toContainText('跳到');
  await page.getByRole('button', { name: '索引', exact: true }).click();
  await expect(page.locator('.tl-dock-wrapper')).toBeHidden();
  // 手机端默认进入阅读模式，正文公式直接排版
  await expect(page.getByRole('article', { name: 'Markdown 阅读' })).toBeVisible();
  await expect(page.locator('.notes-reading .katex')).toBeVisible();
  // 进入编辑：实时预览里也渲染公式
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(page.locator('.notes-writing .katex')).toBeVisible();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.getByRole('article', { name: 'Markdown 阅读' })).toBeVisible();
  await page.getByRole('button', { name: '另一篇', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('目标');
  await expect(page.locator('.notes-backlinks summary')).toHaveText('反向链接（1）');
  await page.getByRole('button', { name: '笔记操作' }).click();
  await page.getByRole('dialog', { name: '笔记操作' }).getByRole('button', { name: '移到回收站' }).click();
  await expect(page.getByRole('heading', { name: '中文笔记' })).toBeVisible();
  await page.getByRole('button', { name: '笔记操作' }).click();
  await page.getByRole('dialog', { name: '笔记操作' }).getByRole('button', { name: '恢复笔记' }).click();
  await page.getByRole('button', { name: '返回笔记列表' }).click();
  await expect(page.getByRole('button', { name: '目标', exact: true })).toBeVisible();
  await expect(page.locator('.tl-dock-wrapper')).toBeVisible();
  expect(await page.locator('#view-notes').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
});

test('keeps a long note editable during IME composition and exports folders with exact text', async ({ page, context }) => {
  await page.goto('/');
  await openNotes(page);
  const source = Array.from({ length: 1800 }, (_, index) => `## 第 ${index + 1} 节\n\n内容 **${index}**\n`).join('\n');
  await page.locator('#view-notes input[type=file]').setInputFiles({
    name: '长文.md', mimeType: 'text/markdown', buffer: Buffer.from(source),
  });
  const editor = page.getByLabel('Markdown 正文');
  await editor.click();
  await editor.press('Control+End');
  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
  await cdp.send('Input.insertText', { text: '中文输入完成' });
  await expect(editor).toContainText('中文输入完成');
  expect(await editor.locator('.cm-line').count()).toBeLessThan(500);
  await page.getByRole('button', { name: '移动到文件夹' }).click();
  await page.getByLabel('文件夹路径').fill('项目/研究');
  await page.getByRole('button', { name: '移动', exact: true }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '导出笔记库' }).click(),
  ]);
  const archive = unzipSync(new Uint8Array(await readFile((await download.path())!)));
  expect(strFromU8(archive['项目/研究/长文.md'])).toBe(source + '中文输入完成');
});

test('syncs independent devices and merges edits made during a disconnected session', async ({ browser, baseURL }) => {
  const owner = 'gh_123456789';
  const roomName = `workspace-${owner}-notes-`;
  const rooms = new Map<string, { doc: Y.Doc; peers: Set<WebSocketRoute> }>();
  const socketsByDevice = [new Set<WebSocketRoute>(), new Set<WebSocketRoute>()];
  const offline = [false, false];
  let nextActor = 10;
  const contexts = await Promise.all([browser.newContext({ baseURL }), browser.newContext({ baseURL })]);
  try {
    await Promise.all(contexts.map((context, device) => context.routeWebSocket(
      new RegExp(`^wss://api\\.liveblocks\\.io/.*[?&]roomId=${roomName}`),
      socket => {
        if (offline[device]) { void socket.close({ code: 1013 }); return; }
        const name = new URL(socket.url()).searchParams.get('roomId')!;
        const room = rooms.get(name) ?? { doc: new Y.Doc(), peers: new Set<WebSocketRoute>() };
        rooms.set(name, room);
        room.peers.add(socket);
        socketsByDevice[device].add(socket);
        const actor = nextActor++;
        socket.onClose(() => { room.peers.delete(socket); socketsByDevice[device].delete(socket); });
        socket.send(JSON.stringify({ type: 104, actor, nonce: String(actor), scopes: ['room:write'], users: {}, meta: {} }));
        const response = (update: Uint8Array, stateVector: string | null) => JSON.stringify([{
          type: 300, update: Buffer.from(update).toString('base64'), stateVector, isSync: stateVector !== null,
          remoteSnapshotHash: createHash('sha256').update(Y.encodeSnapshot(Y.snapshot(room.doc))).digest('base64'),
        }]);
        socket.onMessage(message => {
          if (message === 'ping') { socket.send('pong'); return; }
          const updates = JSON.parse(message.toString()) as { type: number; vector?: string; update?: string }[];
          for (const update of updates) {
            if (update.type === 300 && update.vector) {
              socket.send(response(Y.encodeStateAsUpdate(room.doc, Buffer.from(update.vector, 'base64')),
                Buffer.from(Y.encodeStateVector(room.doc)).toString('base64')));
            } else if (update.type === 301 && update.update) {
              const data = Buffer.from(update.update, 'base64');
              Y.applyUpdate(room.doc, data);
              const acknowledgement = response(data, null);
              for (const peer of room.peers) peer.send(acknowledgement);
            }
          }
        });
      },
    )));
    const [first, second] = await Promise.all(contexts.map(context => context.newPage()));
    const open = async (page: Page) => {
      await page.goto('/');
      await page.evaluate(async account => {
        const { acquireNotebook } = await import('/src/notes/noteStore.ts');
        window.noteTest = acquireNotebook(account);
        if (!await window.noteTest.notebook.catalog.ready) throw new Error('Catalog hydration failed');
      }, owner);
    };
    await Promise.all([open(first), open(second)]);
    const id = await first.evaluate(async () => {
      const testState = window.noteTest!;
      const noteId = await testState.notebook.create('同步测试', '原文');
      testState.document = testState.notebook.select(noteId);
      return noteId;
    });
    await expect.poll(() => second.evaluate(noteId => window.noteTest!.notebook.notes.get(noteId)?.title, id)).toBe('同步测试');
    await second.evaluate(noteId => {
      window.noteTest!.document = window.noteTest!.notebook.select(noteId);
    }, id);
    const text = (page: Page) => page.evaluate(() => window.noteTest!.document!.doc.getText('markdown').toString());
    await expect.poll(() => text(second)).toBe('原文');
    await expect.poll(() => first.evaluate(() => window.noteTest!.document!.getState())).toBe('synced');
    offline[0] = true;
    await Promise.all(Array.from(socketsByDevice[0], socket => socket.close({ code: 1013 })));
    await first.evaluate(() => window.noteTest!.document!.doc.getText('markdown').insert(0, '离线前缀：'));
    await second.evaluate(() => window.noteTest!.document!.doc.getText('markdown').insert(2, '：在线后缀'));
    await expect.poll(() => {
      const room = rooms.get(roomName + id);
      return room?.doc.getText('markdown').toString();
    }).toBe('原文：在线后缀');
    await first.evaluate(() => window.noteTest!.release());
    offline[0] = false;
    await open(first);
    // The note is not selected on this device after reopening. Its earlier write still reaches the other device.
    await expect.poll(() => text(second), { timeout: 15_000 }).toBe('离线前缀：原文：在线后缀');
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    for (const room of rooms.values()) room.doc.destroy();
  }
});
