import type { WorkspaceBackup } from './workspaceBackup';
import { boardContentIsEqual } from '@/whiteboard/model';

type Rows = { id: string }[];
const byKey = (values: object) => Object.entries(values).map(([id, value]) => ({ id, value }));
const flatten = <T extends { [K in keyof T]: Rows }>(collections: T): Rows =>
  (Object.entries(collections) as [string, Rows][])
    .flatMap(([field, rows]) => rows.map((value) => ({ id: field + '/' + value.id, value })));

const sections: { label: string; rows: (backup: WorkspaceBackup) => Rows | undefined }[] = [
  { label: '时间轴与项目文档', rows: (backup) => flatten(backup.timeline) },
  { label: '人生规划', rows: (backup) => flatten(backup.lifeMap) },
  { label: 'EBB 复习', rows: ({ ebb: { ebbSettings, ...collections } }) =>
    [...flatten(collections), ...byKey({ ebbSettings })] },
  { label: '每日安排', rows: (backup) => byKey(backup.daily.schedules) },
  { label: '知识库', rows: (backup) => backup.graph.nodes },
  { label: '旧地图与图片', rows: ({ mindMap }) => mindMap && flatten({
    documents: mindMap.documents, assets: mindMap.assets ?? [], index: byKey({ index: mindMap.index }),
  }) },
  { label: '每日复盘与文字草稿', rows: ({ reviews }) => reviews && flatten({
    dates: reviews.reviews.map((value) => ({ id: value.reviewDate, value })), drafts: byKey(reviews.textDrafts),
  }) },
  { label: '时间轴偏好', rows: ({ settings }) => settings?.timelineViewPreferences === undefined
    ? undefined : byKey(settings) },
];

export const backupCoverageLabels = [...sections.map(({ label }) => label), '白板与嵌入图片'];
export const backupLocalOnly = '复盘原始录音、白板历史版本，以及此设备的登录和同步状态';

function equal(before: unknown, after: unknown): boolean {
  if (before === after) return true;
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return false;
  if (Array.isArray(before) !== Array.isArray(after)) return false;
  const entries = Object.entries(before);
  return entries.length === Object.keys(after).length && entries.every(([key, value]) =>
    Object.prototype.hasOwnProperty.call(after, key) && equal(value, (after as Record<string, unknown>)[key]));
}

export function previewWorkspaceRestore(current: WorkspaceBackup, incoming: WorkspaceBackup): string[] {
  const lines = sections.map(({ label, rows }) => {
    const next = rows(incoming);
    if (!next) return `${label}未包含在备份中，保留本机内容`;
    const existing = new Map(rows(current)?.map((row) => [row.id, row]));
    let added = 0;
    let changed = 0;
    for (const row of next) {
      const before = existing.get(row.id);
      if (!before) added++;
      else if (!equal(before, row)) changed++;
      existing.delete(row.id);
    }
    return `${label}新增 ${added}，替换 ${changed}，移除 ${existing.size}`;
  });
  if (incoming.whiteboards) {
    const existing = new Map(current.whiteboards?.boards.map((board) => [board.id, board]));
    const added = incoming.whiteboards.boards.filter((board) => !existing.has(board.id)).length;
    const conflicts = incoming.whiteboards.boards.filter((board) => {
      const before = existing.get(board.id);
      return before && !boardContentIsEqual(before, board);
    }).length;
    lines.push(`白板新增 ${added}，有 ${conflicts} 份内容冲突的白板会另存为副本`);
  } else {
    lines.push('白板未包含在备份中，保留本机内容');
  }
  lines.push(`本机专属数据包括${backupLocalOnly}`);
  return lines;
}
