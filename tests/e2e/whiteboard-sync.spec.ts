import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { createSessionCookie } from '../../functions/_lib/session';
import type { ReviewEnv } from '../../functions/_lib/reviews';
import { createWhiteboardD1 } from '../fixtures/whiteboard-d1';
import { onRequestGet as listWhiteboards } from '../../functions/api/whiteboards/index';
import { onRequestGet as loadWhiteboard, onRequestPut as saveWhiteboard } from '../../functions/api/whiteboards/[id]';
import { onRequestGet as loadImage, onRequestPut as saveImage } from '../../functions/api/whiteboard-images/[id]';
import type { CloudBoard } from '../../src/whiteboard/model';

const owner = 'gh_12345';

async function connect(context: BrowserContext, env: ReviewEnv, cookie: string) {
  await context.addInitScript(() => { Reflect.deleteProperty(window, 'showOpenFilePicker'); });
  await context.route(/\/api\/(whiteboards|whiteboard-images)(\/|\?|$)/, async (route) => {
    const incoming = route.request();
    const url = new URL(incoming.url());
    const [, , resource, id] = url.pathname.split('/');
    const headers = new Headers(incoming.headers());
    headers.set('Cookie', cookie);
    headers.set('Origin', url.origin);
    const request = new Request(url, {
      method: incoming.method(),
      headers,
      body: incoming.postData() ?? undefined,
    });
    const put = request.method === 'PUT';
    const handler = resource === 'whiteboard-images' ? (put ? saveImage : loadImage)
      : id ? (put ? saveWhiteboard : loadWhiteboard) : listWhiteboards;
    const response = await handler({ request, env, params: { id } });
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
  });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate(async (userId) => {
    const [{ createElement, createRoot }, { AuthContext }, { default: Workspace }, { startWhiteboardSync }] = await Promise.all([
      import('/src/testing/reactTestAccess.ts'),
      import('/src/auth/AuthContext.ts'),
      import('/src/whiteboard/WhiteboardEntry.tsx'),
      import('/src/whiteboard/sync.ts'),
    ]);
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;inset:0;z-index:9999';
    document.body.append(probe);
    startWhiteboardSync(userId);
    createRoot(probe).render(createElement(AuthContext.Provider, {
      value: { enabled: true, status: 'authenticated', userId, async logout() {}, retry() {} },
    }, createElement(Workspace, {})));
  }, owner);
  await expect(page.getByTestId('whiteboard-canvas').locator('canvas.interactive')).toBeVisible();
  return page;
}

async function insertImage(page: Page) {
  const bytes = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const fill = canvas.getContext('2d')!;
    fill.fillStyle = 'blue';
    fill.fillRect(0, 0, 32, 32);
    return canvas.toDataURL().split(',')[1];
  });
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('toolbar-image').locator('..').click();
  await (await chooser).setFiles({ name: 'image.png', mimeType: 'image/png', buffer: Buffer.from(bytes, 'base64') });
  await page.getByTestId('whiteboard-canvas').locator('canvas.interactive').click({ position: { x: 350, y: 300 } });
}

async function draw(page: Page, shape: string, offset: number) {
  const canvas = page.getByTestId('whiteboard-canvas').locator('canvas.interactive');
  const box = (await canvas.boundingBox())!;
  await page.getByTestId(`toolbar-${shape}`).locator('..').click();
  await page.mouse.move(box.x + offset, box.y + 190);
  await page.mouse.down();
  await page.mouse.move(box.x + offset + 90, box.y + 245, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByText('已保存到此设备', { exact: true })).toBeVisible();
}

test('two devices sync existing boards and images, merge offline drawings, and keep a conflict copy', async ({ browser, baseURL }) => {
  const { db, sqlite } = createWhiteboardD1();
  const env = { SMARTLINE_SESSION_SECRET: 'local-whiteboard-test-session-fixture-long-value', REVIEW_DB: db };
  const cookie = (await createSessionCookie('12345', 'test', env)).split(';')[0];
  const desktop = await browser.newContext({ baseURL, viewport: { width: 1200, height: 850 } });
  const other = await browser.newContext({ baseURL, viewport: { width: 850, height: 900 } });
  try {
    const first = await connect(desktop, env, cookie);
    const id = await first.getByLabel('打开白板').inputValue();
    const readRemote = (): CloudBoard | null => {
      const chunks = sqlite.prepare("SELECT body FROM whiteboard_chunks WHERE kind = 'board' AND object_id = ? ORDER BY part").all(id);
      return chunks.length ? JSON.parse(chunks.map(({ body }) => body).join('')) as CloudBoard : null;
    };
    await first.getByLabel('白板名称').fill('跨设备草图');
    await insertImage(first);
    await expect.poll(() => readRemote()?.elements.map(({ type }) => type) ?? []).toContain('image');
    await expect.poll(() => Object.keys(readRemote()?.files ?? {}).length).toBe(1);

    const second = await connect(other, env, cookie);
    await expect(second.getByLabel('白板名称')).toHaveValue('跨设备草图');
    const imageCount = await second.evaluate(async ({ id, owner }) => {
      const { getBoard } = await import('/src/whiteboard/repository.ts');
      return Object.keys((await getBoard(id, owner))?.scene.files ?? {}).length;
    }, { id, owner });
    expect(imageCount).toBe(1);

    await desktop.setOffline(true);
    await other.setOffline(true);
    await draw(first, 'rectangle', 280);
    await draw(second, 'ellipse', 430);
    await desktop.setOffline(false);
    await expect.poll(() => readRemote()?.elements.map(({ type }) => type) ?? []).toContain('rectangle');
    await other.setOffline(false);
    await expect.poll(() => readRemote()?.elements.map(({ type }) => type).sort()).toEqual(['ellipse', 'image', 'rectangle']);
    expect(new Set(readRemote()?.elements.map(({ index }) => index)).size).toBe(3);
    await first.getByRole('button', { name: /同步白板|查看同步更新/ }).click();
    await expect(first.getByText('白板已同步', { exact: true })).toBeVisible();

    await desktop.setOffline(true);
    await other.setOffline(true);
    await first.getByLabel('白板名称').fill('电脑改名');
    await second.getByLabel('白板名称').fill('另一端改名');
    for (const page of [first, second]) await expect(page.getByText('已保存到此设备', { exact: true })).toBeVisible();
    await desktop.setOffline(false);
    await expect.poll(() => readRemote()?.title, { timeout: 15_000 }).toBe('电脑改名');
    await other.setOffline(false);
    await expect.poll(async () => (await second.getByLabel('打开白板').locator('option').allTextContents()).sort(), { timeout: 15_000 })
      .toEqual(['另一端改名（冲突副本）', '电脑改名']);
    await second.getByRole('button', { name: /同步白板|查看同步更新/ }).click();
    await expect.poll(() => sqlite.prepare("SELECT body FROM whiteboard_chunks WHERE kind = 'board'").all()
      .map(({ body }) => JSON.parse(body as string).title)).toContain('另一端改名（冲突副本）');

    await second.getByRole('button', { name: '白板列表', exact: true }).click();
    const library = second.getByRole('dialog', { name: '白板列表' });
    await library.getByRole('article', { name: '电脑改名', exact: true }).getByRole('button', { name: '移到回收站' }).click();
    await expect.poll(() => Boolean(readRemote()?.management?.trashedAt)).toBe(true);
    await first.getByRole('button', { name: /同步白板|查看同步更新/ }).click();
    await expect(first.getByLabel('打开白板').getByRole('option', { name: '电脑改名', exact: true })).toHaveCount(0);
    await library.getByRole('button', { name: '回收站', exact: true }).click();
    await library.getByRole('article', { name: '电脑改名', exact: true }).getByRole('button', { name: '恢复白板' }).click();
    await expect.poll(() => readRemote()?.management?.trashedAt).toBeUndefined();
  } finally {
    await Promise.all([desktop.close(), other.close()]);
    sqlite.close();
  }
});

test('revalidates the cloud directory with If-None-Match and still uploads local boards when it is unchanged', async ({ browser, baseURL }) => {
  const { db, sqlite } = createWhiteboardD1();
  const env = { SMARTLINE_SESSION_SECRET: 'local-whiteboard-test-session-fixture-long-value', REVIEW_DB: db };
  const cookie = (await createSessionCookie('12345', 'test', env)).split(';')[0];
  const context = await browser.newContext({ baseURL, viewport: { width: 1200, height: 850 } });
  const directoryCalls: Array<{ ifNoneMatch: string | null; status: number }> = [];
  await context.route(/\/api\/(whiteboards|whiteboard-images)(\/|\?|$)/, async (route) => {
    const incoming = route.request();
    const url = new URL(incoming.url());
    const [, , resource, id] = url.pathname.split('/');
    const headers = new Headers(incoming.headers());
    headers.set('Cookie', cookie);
    headers.set('Origin', url.origin);
    const request = new Request(url, {
      method: incoming.method(),
      headers,
      body: incoming.postData() ?? undefined,
    });
    const put = request.method === 'PUT';
    const handler = resource === 'whiteboard-images' ? (put ? saveImage : loadImage)
      : id ? (put ? saveWhiteboard : loadWhiteboard) : listWhiteboards;
    const response = await handler({ request, env, params: { id } });
    if (!id && request.method === 'GET') {
      directoryCalls.push({ ifNoneMatch: incoming.headers()['if-none-match'] ?? null, status: response.status });
    }
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: response.status === 304 ? undefined : await response.text(),
    });
  });
  try {
    const page = await context.newPage();
    await page.goto('/');
    const outcome = await page.evaluate(async (userId) => {
      const { saveBoard } = await import('/src/whiteboard/repository.ts');
      const { syncWhiteboards, whiteboardSyncState } = await import('/src/whiteboard/sync.ts');
      await syncWhiteboards(userId);
      await syncWhiteboards(userId);
      await saveBoard({ id: 'local-directory-board', title: '本地目录测试', updatedAt: Date.now(), scene: { elements: [], files: {} } }, undefined, userId);
      await syncWhiteboards(userId);
      await syncWhiteboards(userId);
      return { state: whiteboardSyncState(userId), cache: localStorage.getItem(`smartline.whiteboards.directory.v1.${userId}`) };
    }, owner);
    expect(outcome.state).toBe('synced');
    expect(directoryCalls.map(({ status }) => status)).toEqual([200, 304, 304, 200]);
    const initialEtag = directoryCalls[1]!.ifNoneMatch;
    expect(directoryCalls[0]!.ifNoneMatch).toBeNull();
    expect(initialEtag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(directoryCalls[2]!.ifNoneMatch).toBe(initialEtag);
    expect(directoryCalls[3]!.ifNoneMatch).toBe(initialEtag);
    const cache = JSON.parse(outcome.cache ?? '{}') as { etag?: string; entries?: unknown };
    expect(cache.etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(cache.etag).not.toBe(initialEtag);
    expect(cache.entries).toEqual([['local-directory-board', expect.any(String)]]);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM whiteboard_objects WHERE kind = 'board'").get()?.count).toBe(1);
  } finally {
    await context.close();
    sqlite.close();
  }
});
