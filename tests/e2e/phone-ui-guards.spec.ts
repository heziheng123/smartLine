import { expect, test, type Page } from '@playwright/test';

/**
 * 手机端 UI 回归护栏（390×844 与 320×568）：
 * - 复盘全屏层不溢出视口、隐藏底栏/FAB、内部控件 ≥44px
 * - 项目详情抽屉顶栏标题可读、触控目标 ≥44px、隐藏底栏
 * - FAB 不遮挡页面按钮；无横向溢出
 */

type Audit = {
  docOverflow: number;
  rootOverflow: number;
  small: { t: string; w: number; h: number }[];
  fabHits: string[];
};

async function auditViewport(page: Page) {
  return page.evaluate<Audit>(() => {
    const vw = window.innerWidth;
    const root = document.querySelector('.phone-workspace') as HTMLElement | null;
    const visible = (el: Element) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0' && rect.width > 0 && rect.height > 0;
    };
    const small: { t: string; w: number; h: number }[] = [];
    root?.querySelectorAll('button, a[href], [role="button"], select, summary, input:not([type="file"])').forEach((el) => {
      if (!visible(el) || (el as HTMLButtonElement).disabled || el.closest('[aria-hidden="true"]')) return;
      const rect = el.getBoundingClientRect();
      if (rect.width < 43.5 || rect.height < 43.5) {
        small.push({ t: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 16), w: Math.round(rect.width), h: Math.round(rect.height) });
      }
    });
    const fab = document.querySelector('.phone-fab');
    const fabHits: string[] = [];
    if (fab && visible(fab)) {
      const fr = fab.getBoundingClientRect();
      root?.querySelectorAll('button').forEach((el) => {
        if (el === fab || !visible(el)) return;
        const r = el.getBoundingClientRect();
        if (r.bottom < fr.top || r.top > fr.bottom || r.right < fr.left || r.left > fr.right) return;
        const x = Math.min(Math.max(fr.left + 8, r.left + 4), r.right - 4, fr.right - 4);
        const y = Math.min(Math.max(fr.top + 8, r.top + 4), r.bottom - 4, fr.bottom - 4);
        const top = document.elementFromPoint(x, y);
        if (top && fab.contains(top)) fabHits.push((el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 12));
      });
    }
    return {
      docOverflow: Math.max(0, document.documentElement.scrollWidth - vw),
      rootOverflow: root ? Math.max(0, root.scrollWidth - root.clientWidth) : 0,
      small,
      fabHits: [...new Set(fabHits)],
    };
  });
}

async function seedProject(page: Page) {
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/testing/workspaceStoreAccess.ts');
    const pad = (n: number) => String(n).padStart(2, '0');
    const date = (offset: number) => {
      const value = new Date();
      value.setDate(value.getDate() + offset);
      return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
    };
    const store = useTimelineStore.getState();
    if (store.tasks.some((task: { id: string }) => task.id === 'phone-guard-1')) return;
    store.addTask({
      id: 'phone-guard-1',
      name: '考研数学强化冲刺阶段复习计划',
      start: date(-10),
      end: date(20),
      color: '#6366f1',
      blocks: [
        { type: 'smart-task', id: 'phone-guard-b1', header: { title: '高数第五章习题', tag: '学习', tagColor: '#8b5cf6', date: date(0), duration: 60, isCompleted: false }, body: '' },
        { type: 'smart-task', id: 'phone-guard-b2', header: { title: '线代矩阵复习', tag: '学习', tagColor: '#8b5cf6', date: date(0), duration: 30, isCompleted: true }, body: '' },
      ],
    });
  });
  await page.waitForTimeout(400);
}

test.describe('phone ui guards', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('daily review overlay fits the viewport, covers dock and keeps 44px targets', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.tl-app--phone')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: '写复盘' }).click();
    const dialog = page.getByRole('dialog', { name: '每日复盘' });
    await expect(dialog).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean(document.querySelector('.review-view__header')))).toBeTruthy();

    const layout = await page.evaluate(() => {
      const view = document.querySelector('.review-view') as HTMLElement;
      const rect = view.getBoundingClientRect();
      const overlay = document.querySelector('.phone-review-overlay') as HTMLElement;
      const dock = document.querySelector('.tl-dock-wrapper') as HTMLElement;
      const fab = document.querySelector('.phone-fab') as HTMLElement;
      const small: string[] = [];
      overlay.querySelectorAll('button, summary, select').forEach((el) => {
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || box.width === 0 || box.height === 0 || (el as HTMLButtonElement).disabled) return;
        if (box.width < 43.5 || box.height < 43.5) small.push(`${(el.textContent || '').trim().slice(0, 12)}:${Math.round(box.width)}x${Math.round(box.height)}`);
      });
      return {
        viewWidth: Math.round(rect.width),
        viewHeight: Math.round(rect.height),
        vw: window.innerWidth,
        vh: window.innerHeight,
        overflow: Math.max(0, view.scrollWidth - view.clientWidth),
        overlayZ: Number(getComputedStyle(overlay).zIndex),
        dockDisplay: dock ? getComputedStyle(dock).display : 'none',
        fabDisplay: fab ? getComputedStyle(fab).display : 'none',
        small,
      };
    });
    expect(layout.viewWidth).toBe(layout.vw);
    expect(layout.viewHeight).toBe(layout.vh);
    expect(layout.overflow).toBeLessThanOrEqual(2);
    expect(layout.overlayZ).toBeGreaterThan(6000);
    expect(layout.dockDisplay).toBe('none');
    expect(layout.fabDisplay).toBe('none');
    expect(layout.small).toEqual([]);

    // 归档页同样不溢出、可返回（归档 tab 在 overlay 的 review-page-tabs 里）
    await page.locator('.review-page-tabs').getByRole('button', { name: '所有记录' }).click();
    await expect(page.getByRole('heading', { name: '过去的复盘' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    await page.getByRole('button', { name: '返回每日安排' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.tl-dock-wrapper')).toBeVisible();
  });

  test('project drawer keeps a readable title and 44px targets while covering the dock', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.tl-app--phone')).toBeVisible({ timeout: 30_000 });
    await seedProject(page);
    await page.getByTitle('项目规划', { exact: true }).click();
    await page.locator('.phone-card__main').first().click();
    const drawer = page.locator('.tl-global-project-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('.pdv-title-text')).toBeVisible();
    await expect.poll(() => page.locator('.tl-global-project-drawer .stb-action-btn').first().evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBeGreaterThanOrEqual(44);

    const info = await page.evaluate(() => {
      const root = document.querySelector('.tl-global-project-drawer') as HTMLElement;
      const title = root.querySelector('.pdv-title-text') as HTMLElement;
      const small: string[] = [];
      // 只统计稳定态控件（排除：打开瞬间下拉菜单被自动关闭时的过渡态、非交互的聚焦勾选框）
      root.querySelectorAll('button, [role="button"], summary, select, input:not([type="checkbox"])').forEach((el) => {
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || box.width === 0 || box.height === 0 || el.closest('[aria-hidden="true"]') || (el as HTMLButtonElement).disabled) return;
        if (box.width < 43.5 || box.height < 43.5) small.push(`${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 14)}:${Math.round(box.width)}x${Math.round(box.height)}`);
      });
      const dock = document.querySelector('.tl-dock-wrapper') as HTMLElement;
      const actions = root.querySelector('.pdv-header-actions') as HTMLElement;
      return {
        z: Number(getComputedStyle(root).zIndex),
        dockDisplay: dock ? getComputedStyle(dock).display : 'none',
        titleWidth: Math.round(title.getBoundingClientRect().width),
        actionsRight: Math.round(actions.getBoundingClientRect().right),
        vw: window.innerWidth,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        small,
      };
    });
    expect(info.z).toBeGreaterThan(5000);
    expect(info.dockDisplay).toBe('none');
    expect(info.titleWidth).toBeGreaterThanOrEqual(72);
    expect(info.actionsRight).toBeLessThanOrEqual(info.vw);
    expect(info.docOverflow).toBe(0);
    expect(info.small).toEqual([]);

    // 关闭后恢复底栏与页面
    await drawer.locator('.pdv-back').first().click();
    await expect(drawer).toHaveCount(0);
    await expect(page.locator('.tl-dock-wrapper')).toBeVisible();
    await expect(page.locator('.tl-app')).not.toHaveClass(/tl-app--project-drawer-open/);
  });

  test('phone pages have no horizontal overflow and floating action does not cover buttons', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.tl-app--phone')).toBeVisible({ timeout: 30_000 });
    await seedProject(page);
    for (const title of ['日程', '项目规划', '周矩阵', '艾宾浩斯复习', '知识大盘']) {
      await page.getByTitle(title, { exact: true }).click();
      await page.waitForTimeout(600);
      const workspace = page.locator('.phone-workspace');
      await workspace.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(300);
      const audit = await auditViewport(page);
      expect(audit.docOverflow, `${title} doc overflow`).toBe(0);
      expect(audit.rootOverflow, `${title} workspace overflow`).toBe(0);
      expect(audit.small, `${title} small targets`).toEqual([]);
      expect(audit.fabHits, `${title} fab overlap`).toEqual([]);
    }
  });
});

test.describe('phone narrow guards', () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

  test('narrow daily hero stats wrap to 2x2 and quick actions avoid the FAB', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.tl-app--phone')).toBeVisible({ timeout: 30_000 });
    const info = await page.evaluate(() => {
      const stats = document.querySelector('.phone-hero__stats') as HTMLElement;
      const columns = getComputedStyle(stats).gridTemplateColumns.split(' ').length;
      const clipped = [...stats.querySelectorAll('span')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent);
      const fab = (document.querySelector('.phone-fab') as HTMLElement).getBoundingClientRect();
      const hit: string[] = [];
      document.querySelectorAll('.phone-workspace button').forEach((el) => {
        if (el.classList.contains('phone-fab')) return;
        const r = el.getBoundingClientRect();
        if (r.bottom < fab.top || r.top > fab.bottom || r.right < fab.left || r.left > fab.right) return;
        const top = document.elementFromPoint(Math.min(Math.max(fab.left + 8, r.left + 4), r.right - 4), Math.min(Math.max(fab.top + 8, r.top + 4), r.bottom - 4));
        if (top && el.contains(top)) hit.push((el.textContent || '').trim().slice(0, 10));
      });
      return { columns, clipped, fabHits: hit, overflow: document.documentElement.scrollWidth - window.innerWidth };
    });
    expect(info.columns).toBe(2);
    expect(info.clipped).toEqual([]);
    expect(info.fabHits).toEqual([]);
    expect(info.overflow).toBe(0);
  });

  test('narrow project drawer hides secondary header actions and keeps title readable', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.tl-app--phone')).toBeVisible({ timeout: 30_000 });
    await seedProject(page);
    await page.getByTitle('项目规划', { exact: true }).click();
    await page.locator('.phone-card__main').first().click();
    const drawer = page.locator('.tl-global-project-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('.pdv-title-text')).toBeVisible();
    await expect.poll(() => page.locator('.tl-global-project-drawer .stb-action-btn').first().evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBeGreaterThanOrEqual(44);
    const info = await page.evaluate(() => {
      const root = document.querySelector('.tl-global-project-drawer') as HTMLElement;
      const title = root.querySelector('.pdv-title-text') as HTMLElement;
      const actions = root.querySelector('.pdv-header-actions') as HTMLElement;
      const hidden = [...actions.children].filter((el) => getComputedStyle(el).display === 'none').length;
      return {
        titleWidth: Math.round(title.getBoundingClientRect().width),
        actionsRight: Math.round(actions.getBoundingClientRect().right),
        vw: window.innerWidth,
        hidden,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(info.titleWidth).toBeGreaterThanOrEqual(72);
    expect(info.actionsRight).toBeLessThanOrEqual(info.vw);
    expect(info.hidden).toBeGreaterThanOrEqual(3);
    expect(info.overflow).toBe(0);
  });
});
