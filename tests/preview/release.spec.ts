import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext } from '@playwright/test';
import { onRequestGet as readSession } from '../../functions/api/auth/session';
import { onRequestGet as readReview, onRequestPost as writeReview } from '../../functions/api/reviews/[date]';
import { onRequestGet as listBoards } from '../../functions/api/whiteboards/index';
import { onRequestGet as readBoard, onRequestPut as writeBoard } from '../../functions/api/whiteboards/[id]';
import { onRequestGet as readImage, onRequestPut as writeImage } from '../../functions/api/whiteboard-images/[id]';
import { createSessionCookie } from '../../functions/_lib/session';
import type { ReviewEnv } from '../../functions/_lib/reviews';
import { createWhiteboardD1 } from '../fixtures/whiteboard-d1';

async function attachPreviewApi(context: BrowserContext, env: ReviewEnv) {
  await context.addInitScript(() => {
    Reflect.deleteProperty(window, 'showOpenFilePicker');
    Reflect.deleteProperty(window, 'showSaveFilePicker');
  });
  await context.route('**/api/**', async (route) => {
    const incoming = route.request();
    const url = new URL(incoming.url());
    const [, , resource, id] = url.pathname.split('/');
    const request = new Request(url, {
      method: incoming.method(), headers: await incoming.allHeaders(), body: incoming.postData() ?? undefined,
    });
    const put = request.method === 'PUT';
    const handler = resource === 'auth' && id === 'session' ? readSession
      : resource === 'reviews' && id && !url.pathname.split('/')[4] ? (request.method === 'POST' ? writeReview : readReview)
      : resource === 'whiteboard-images' ? (put ? writeImage : readImage)
        : resource === 'whiteboards' ? (id ? (put ? writeBoard : readBoard) : listBoards) : null;
    const response = handler
      ? await handler({ request, env, params: { id, date: id } })
      : new Response('{}', { status: 404 });
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
  });
}

test('an offline review is uploaded when connectivity returns outside the review view', async ({ browser, baseURL }) => {
  const { db, sqlite } = createWhiteboardD1((database) => {
    database.exec(readFileSync(new URL('../../migrations/0001_reviews.sql', import.meta.url), 'utf8'));
  });
  const env = { SMARTLINE_SESSION_SECRET: 'smartline-review-preview-test-fixture-value', REVIEW_DB: db };
  const context = await browser.newContext({ baseURL });
  const other = await browser.newContext({ baseURL });
  try {
    for (const client of [context, other]) {
      await attachPreviewApi(client, env);
      const signed = (await createSessionCookie('12345', 'preview-user', env)).split(';')[0];
      const separator = signed.indexOf('=');
      await client.addCookies([{ name: signed.slice(0, separator), value: signed.slice(separator + 1), url: baseURL! }]);
    }
    let disconnected = false;
    await context.route('**/api/reviews/**', (route) => disconnected ? route.abort('internetdisconnected') : route.fallback());
    const first = await context.newPage();
    await first.goto('/');
    await first.getByTitle('日程', { exact: true }).click();
    const openReview = (page: typeof first) => page.getByRole('button', { name: /写今日复盘|每日复盘/ }).click();
    await openReview(first);
    const text = '断网记下的一段复盘';
    const input = first.getByRole('textbox', { name: '记录今天发生的事' });
    await expect(input).toBeVisible();
    disconnected = true;
    await context.setOffline(true);
    await input.fill(text);
    await first.getByRole('button', { name: '保存为记录' }).click();
    await expect(first.getByRole('textbox', { name: '编辑原始记录' })).toHaveValue(text);
    await expect(first.getByRole('img', { name: '同步状态' })).toHaveAttribute('title', '同步失败，等待重试');
    await first.getByRole('button', { name: '返回每日安排' }).click();
    await expect(input).toHaveCount(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM review_records').get()?.count).toBe(0);

    disconnected = false;
    await context.setOffline(false);
    await expect.poll(() => sqlite.prepare('SELECT payload FROM review_records WHERE user_id = ?').get('12345')?.payload)
      .toContain(text);
    await expect(input).toHaveCount(0);

    const denied = await first.evaluate(async () => {
      const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format();
      const response = await fetch(`/api/reviews/${day}`, { headers: { 'X-SmartLine-Account': 'gh_99999' } });
      return response.status;
    });
    expect(denied).toBe(403);

    const second = await other.newPage();
    await second.goto('/');
    await second.getByTitle('日程', { exact: true }).click();
    await openReview(second);
    await expect(second.getByRole('textbox', { name: '编辑原始记录' })).toHaveValue(text);
  } finally {
    await Promise.all([context.close(), other.close()]);
    sqlite.close();
  }
});

test('production build authenticates and syncs an upgraded IndexedDB whiteboard with an image, then restores an older backup', async ({ browser, baseURL }) => {
  const { db, sqlite } = createWhiteboardD1((database) => {
    for (const file of ['0001_reviews.sql', '0002_voice_transcripts.sql']) {
      database.exec(readFileSync(new URL(`../../migrations/${file}`, import.meta.url), 'utf8'));
    }
    database.exec("INSERT INTO review_records VALUES ('gh_12345', '2026-02-01', 1, 'draft', '{}', '2026-02-01')");
  });
  const env = { SMARTLINE_SESSION_SECRET: 'smartline-preview-test-fixture-not-a-production-secret', REVIEW_DB: db };
  const signed = (await createSessionCookie('12345', 'preview-user', env)).split(';')[0];
  const separator = signed.indexOf('=');
  const cookie = { name: signed.slice(0, separator), value: signed.slice(separator + 1), url: baseURL! };
  const primary = await browser.newContext({ baseURL });
  const secondary = await browser.newContext({ baseURL });
  try {
    await Promise.all([attachPreviewApi(primary, env), attachPreviewApi(secondary, env)]);
    const first = await primary.newPage();
    await first.goto('/');
    await expect(first.getByRole('link', { name: '使用 GitHub 登录' })).toBeVisible();
    const boardId = 'legacy-preview-whiteboard';
    await first.evaluate((id) => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('smart-line-whiteboards', 2);
      open.onupgradeneeded = () => open.result.createObjectStore('boards');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('boards', 'readwrite');
        tx.oncomplete = () => { open.result.close(); resolve(); };
        tx.onabort = () => { open.result.close(); reject(tx.error); };
        tx.objectStore('boards').put({ id, title: '从旧版保留的白板', updatedAt: Date.now(), scene: { elements: [], files: {} } }, id);
      };
    }), boardId);
    await primary.addCookies([cookie]);
    await first.reload();
    await first.getByTitle('白板', { exact: true }).click();
    await expect(first.getByLabel('白板名称')).toHaveValue('从旧版保留的白板');

    const png = await first.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#3344ff';
      ctx.fillRect(0, 0, 32, 32);
      return canvas.toDataURL().split(',')[1];
    });
    const chooser = first.waitForEvent('filechooser');
    await first.getByTestId('toolbar-image').locator('..').click();
    await (await chooser).setFiles({ name: 'preview.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await first.getByTestId('whiteboard-canvas').locator('canvas.interactive').click({ position: { x: 350, y: 240 } });
    await expect.poll(() => sqlite.prepare("SELECT COUNT(*) AS count FROM whiteboard_objects WHERE kind = 'image'").get()?.count).toBe(1);
    await expect.poll(() => sqlite.prepare("SELECT group_concat(body, '') AS board FROM (SELECT body FROM whiteboard_chunks WHERE kind = 'board' AND object_id = ? ORDER BY part)").get(boardId)?.board)
      .toContain('"type":"image"');

    await secondary.addCookies([cookie]);
    const second = await secondary.newPage();
    const downloaded = second.waitForResponse((response) =>
      response.url().includes('/api/whiteboard-images/') && response.ok() && response.request().method() === 'GET');
    await second.goto('/');
    await second.getByTitle('白板', { exact: true }).click();
    await expect(second.getByLabel('白板名称')).toHaveValue('从旧版保留的白板');
    expect(await (await downloaded).text()).toContain(png);

    await first.getByTitle('日程', { exact: true }).click({ timeout: 10_000 });
    await first.getByRole('button', { name: /打开同步与备份/ }).click({ timeout: 10_000 });
    const sync = first.getByRole('dialog', { name: '云同步与完整备份' });
    await expect(sync.getByText('已获云端确认', { exact: true })).toBeVisible();
    const backupDownload = first.waitForEvent('download');
    await sync.getByRole('button', { name: '导出', exact: true }).click();
    const backup = JSON.parse(readFileSync((await (await backupDownload).path())!, 'utf8'));
    backup.schemaVersion = 8;
    delete backup.whiteboards;
    delete backup.reviews;
    delete backup.mindMap;
    await sync.locator('input[type=file]').setInputFiles({
      name: 'legacy.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)),
    });
    const preview = first.getByRole('alertdialog', { name: '恢复预览' });
    await expect(preview.getByText('白板未包含在备份中，保留本机内容')).toBeVisible();
    await preview.getByRole('button', { name: '确认恢复' }).click();
    await expect(sync.getByText('已恢复。', { exact: false })).toBeVisible();
    await first.keyboard.press('Escape');
    await first.getByTitle('白板', { exact: true }).click();
    await expect(first.getByLabel('白板名称')).toHaveValue('从旧版保留的白板');
    expect(sqlite.prepare('SELECT revision FROM review_records WHERE user_id = ?').get('gh_12345')?.revision).toBe(1);
  } finally {
    await Promise.all([primary.close(), secondary.close()]);
    sqlite.close();
  }
});
