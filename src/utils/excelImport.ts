// ============================================================
// 批量导入工具模块
// Excel/CSV 解析 → 数据清洗 → 结构映射 → 模板生成
// 纯前端本地处理，无后端依赖
// ============================================================

import type { Block, SmartTaskBlock, SmartTaskHeader, Task } from '@/types';
import { genBlockId, getTagColor, getValidGraphNodeIds, isQuantityTask } from './blocks';
import { addDays, isValidCalendarDate, makeLocalDayjs, todayStr, formatDateLocal } from './dateSafe';

import { useGraphStore } from '@/graph/store';

// ── 类型定义 ────────────────────────────────────────────────

/** 标准模板列定义 */
export const TEMPLATE_COLUMNS = {
  title: '任务名称',
  tag: '任务类型',
  duration: '预估时长(分钟)',
  date: '排期日期',
  deadline: '截止日期',
  complexity: '复杂度',
  remark: '详情备注',
} as const;

/** 模板列顺序（用于生成下载模板） */
export const TEMPLATE_COLUMN_ORDER = [
  TEMPLATE_COLUMNS.title,
  TEMPLATE_COLUMNS.tag,
  TEMPLATE_COLUMNS.duration,
  TEMPLATE_COLUMNS.date,
  TEMPLATE_COLUMNS.deadline,
  TEMPLATE_COLUMNS.complexity,
  TEMPLATE_COLUMNS.remark,
] as const;

/** 解析后的扁平行（与 Excel 列对应） */
export interface ParsedRow {
  /** 临时行号（用于 React key 与错误定位） */
  _rowId: string;
  title: string;
  tag: string;
  duration: number;
  /** 原始日期字符串（用于错误提示） */
  dateRaw: string;
  /** 规范化后的日期 YYYY-MM-DD（无效时为空串） */
  date: string;
  deadlineRaw: string;
  deadline: string;
  complexity: 'easy' | 'normal' | 'hard';
  remark: string;
  graphNodeId?: string;
  graphNodeIds?: string[];
  graphNodeName?: string;
  /** Original plain-text remark, used to preserve rich text unless the cell changed. */
  _originalRemark?: string;
  /** Original schedule date, used to distinguish unchanged from explicitly cleared. */
  _originalDate?: string;
  /** Hidden business type retained during batch editing. */
  _taskKind?: SmartTaskHeader['taskKind'];
  /** Original graph-node display value, used to preserve the exact node IDs unless edited. */
  _originalGraphNodeName?: string;
  /** 校验错误信息（空字符串表示通过） */
  _error: string;
}

/** 批量排期配置 */
export interface BatchScheduleConfig {
  startDate: string;       // YYYY-MM-DD
  mode: 'count' | 'duration';
  limit: number;           // 每天任务数 or 每天最大分钟数
  skipWeekend: boolean;    // 是否跳过周末
  /** 仅对未排期的行生效；false = 覆盖所有行 */
  onlyEmpty: boolean;
}

// ── 模板生成与下载 ──────────────────────────────────────────

/**
 * 生成标准导入模板 .xlsx 文件并触发下载。
 * 包含表头 + 2 行示例数据 + 列宽优化。
 */
export async function downloadTemplate(): Promise<void> {
  const XLSX = await import('xlsx');
  const headers: string[] = [...TEMPLATE_COLUMN_ORDER];
  const sampleRows: (string | number)[][] = [
    ['马原第一章听课', '看课', 60, '2026-07-10', '', 'normal', '重点：唯物论'],
    ['马原第一章习题', '做题', 45, '2026-07-10', '2026-07-12', 'easy', ''],
  ];

  const aoa: (string | number)[][] = [headers, ...sampleRows];
  const ws = XLSX.utils.aoa_to_sheet(aoa);

  // 列宽优化
  ws['!cols'] = [
    { wch: 24 }, // 任务名称
    { wch: 12 }, // 任务类型
    { wch: 14 }, // 预估时长
    { wch: 14 }, // 排期日期
    { wch: 14 }, // 截止日期
    { wch: 10 }, // 复杂度
    { wch: 30 }, // 详情备注
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '批量导入');

  const dateStr = todayStr();
  XLSX.writeFile(wb, `批量导入模板-${dateStr}.xlsx`);
}

// ── 文件解析 ────────────────────────────────────────────────

/**
 * 解析用户上传的 Excel/CSV 文件为 ParsedRow 数组（未清洗）。
 * 支持的列名容错：任务名称/任务名/名称、任务类型/类型/标签 等。
 */
export async function parseImportFile(file: File): Promise<ParsedRow[]> {
  const XLSX = await import('xlsx');
  const data = await file.arrayBuffer();
  const wb = XLSX.read(data, { type: 'array' });

  const firstSheetName = wb.SheetNames[0];
  if (!firstSheetName) return [];

  const ws = wb.Sheets[firstSheetName];
  // header: 1 → 返回数组的数组，第一行作为表头
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
  if (rows.length < 2) return [];

  const headerRow = rows[0].map((h) => String(h).trim());
  const colMap = buildColumnMap(headerRow);

  // 表头校验：必须包含"任务名称"列（或其别名），否则后续所有行标题为空
  if (colMap.title < 0) {
    throw new Error(
      '未在表头中找到"任务名称"列。请使用标准模板，或确保表头包含：任务名称 / 任务名 / 名称 / title / name',
    );
  }

  const parsed: ParsedRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    // 整行空白 → 跳过
    if (!row || row.every((c) => c === '' || c === null || c === undefined)) continue;

    const title = readCell(row, colMap.title);
    const tag = readCell(row, colMap.tag) || '';
    const durationRaw = readCell(row, colMap.duration);
    const dateRaw = readDateCell(row, colMap.date);
    const deadlineRaw = readDateCell(row, colMap.deadline);
    const complexityRaw = readCell(row, colMap.complexity);
    const remark = readCell(row, colMap.remark);

    parsed.push({
      _rowId: `row-${i}-${Math.random().toString(36).slice(2, 8)}`,
      title: title.trim(),
      tag: tag.trim(),
      duration: parseDuration(durationRaw),
      dateRaw: String(dateRaw ?? '').trim(),
      date: '',
      deadlineRaw: String(deadlineRaw ?? '').trim(),
      deadline: '',
      complexity: parseComplexity(complexityRaw),
      remark: remark.trim(),
      _error: '',
    });
  }

  return cleanseRows(parsed);
}

// ── 数据清洗与规范化 ────────────────────────────────────────

/** 列名 → 列索引映射（支持多种常见别名） */
function buildColumnMap(header: string[]): Record<keyof typeof TEMPLATE_COLUMNS, number> {
  const aliases: Record<keyof typeof TEMPLATE_COLUMNS, string[]> = {
    title: ['任务名称', '任务名', '名称', '标题', 'title', 'name'],
    tag: ['任务类型', '类型', '标签', 'tag', 'type'],
    duration: ['预估时长(分钟)', '预估时长', '时长(分钟)', '时长', 'duration', '时长(分)'],
    date: ['排期日期', '排期', '日期', '计划日期', 'date', 'scheduled'],
    deadline: ['截止日期', '截止', 'deadline', 'due'],
    complexity: ['复杂度', '难度', 'complexity'],
    remark: ['详情备注', '备注', '详情', 'remark', 'note', 'description'],
  };

  const map: Record<keyof typeof TEMPLATE_COLUMNS, number> = {
    title: -1, tag: -1, duration: -1, date: -1, deadline: -1, complexity: -1, remark: -1,
  };

  for (const key of Object.keys(aliases) as (keyof typeof TEMPLATE_COLUMNS)[]) {
    for (let i = 0; i < header.length; i++) {
      const h = header[i].toLowerCase();
      if (aliases[key].some((a) => h === a.toLowerCase() || h === a.toLowerCase().replace(/\(.*?\)/, '').trim())) {
        map[key] = i;
        break;
      }
    }
  }

  return map;
}

function readCell(row: unknown[], colIndex: number): string {
  if (colIndex < 0 || colIndex >= row.length) return '';
  const v = row[colIndex];
  if (v === null || v === undefined) return '';
  return String(v);
}

function parseExcelDateCode(serial: number) {
  if (serial <= 0) return null;
  // Excel incorrectly treats 1900 as a leap year (Lotus 1-2-3 bug).
  if (serial === 60) return { y: 1900, m: 2, d: 29 };
  // For serials > 60: subtract 1 to account for the phantom Feb 29 1900.
  // Use UTC arithmetic throughout to be DST-safe: constructing at UTC midnight
  // (00:00 UTC) and adding days avoids local-timezone DST transitions.
  const days = serial > 60 ? serial - 2 : serial - 1;
  // days=0 → Jan 1 1900; days=1 → Jan 2 1900; ...
  const base = new Date(Date.UTC(1900, 0, 1));
  base.setUTCDate(base.getUTCDate() + days);
  return { y: base.getUTCFullYear(), m: base.getUTCMonth() + 1, d: base.getUTCDate() };
}

/**
 * 读取日期列的原始值，直接格式化为 YYYY-MM-DD。
 * 绕过 String(Date) → dayjs(string) 链路，避免时区偏移。
 * - Date 对象：SheetJS numdate() 按本地时间创建，取本地分量即可
 * - 数字：Excel 序列号，用 parseExcelDateCode（纯数学，无时区）
 * - 字符串：交给 normalizeDate 处理
 */
function readDateCell(row: unknown[], colIndex: number): string {
  if (colIndex < 0 || colIndex >= row.length) return '';
  const v = row[colIndex];
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  if (typeof v === 'number') {
    const date = parseExcelDateCode(v);
    if (date && date.y) {
      return `${date.y}-${String(date.m).padStart(2, '0')}-${String(date.d).padStart(2, '0')}`;
    }
  }
  return String(v);
}

/** 解析时长：失败时返回默认值 30 */
export function parseDuration(raw: string): number {
  if (!raw) return 30;
  const match = raw.replace(',', '.').match(/\d+(?:\.\d+)?/);
  if (!match) return 30;
  const parsed = Number(match[0]);
  if (!Number.isFinite(parsed) || parsed <= 0) return 30;
  const usesHours = /小时|小時|hours?|hrs?|h\b/i.test(raw);
  return usesHours ? parsed * 60 : parsed;
}

/** 解析复杂度 */
function parseComplexity(raw: string): 'easy' | 'normal' | 'hard' {
  const s = raw.toLowerCase().trim();
  if (s === 'easy' || s === '简单' || s === '易') return 'easy';
  if (s === 'hard' || s === '困难' || s === '难') return 'hard';
  return 'normal';
}

/** 清洗：日期规范化 + 默认值 + 校验 */
export function cleanseRows(rows: ParsedRow[]): ParsedRow[] {
  return rows.map((r) => {
    // 过滤空行：任务名称为空时直接丢弃（在 parseImportFile 已做了整行空判断，
    // 这里再做一次单字段判断，避免进入校验流程）
    if (!r.title) return { ...r, _error: '任务名称为空（已忽略）' };

    const date = normalizeDate(r.dateRaw);
    const deadline = r.deadlineRaw ? normalizeDate(r.deadlineRaw) : '';

    let error = '';
    if (!r.title.trim()) {
      error = '任务名称不能为空';
    } else if (r.dateRaw && !date) {
      error = `日期格式无法识别：${r.dateRaw}`;
    } else if (isQuantityTask({ taskKind: r._taskKind }) && !date) {
      error = '数量任务必须保留开始日期';
    } else if (r.deadlineRaw && !deadline) {
      error = `截止日期格式无法识别：${r.deadlineRaw}`;
    } else if (date && deadline && deadline < date) {
      error = '截止日期不能早于排期日期';
    }

    return {
      ...r,
      tag: r.tag || '未分类',
      date,
      deadline,
      _error: error,
    };
  });
}

/**
 * 日期格式抹平：支持
 *   - Excel 数字时间戳（cellDates 已转 Date 对象）
 *   - 2026-07-04 / 2026/7/4 / 2026.7.4
 *   - 7-4 / 7/4（默认补当前年）
 *   - Date 对象
 * 返回 YYYY-MM-DD；无法识别返回空字符串。
 */
export function normalizeDate(raw: string | Date | number): string {
  if (!raw) return '';
  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return '';
    // 直接取本地分量，避免 dayjs 时区偏移
    const y = raw.getFullYear();
    const m = String(raw.getMonth() + 1).padStart(2, '0');
    const d = String(raw.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  if (typeof raw === 'number') {
    // Excel 序列号（自 1900-01-01 起的天数）
    const date = parseExcelDateCode(raw);
    if (date && date.y) {
      return `${date.y}-${String(date.m).padStart(2, '0')}-${String(date.d).padStart(2, '0')}`;
    }
    return '';
  }

  const s = String(raw).trim();
  if (!s) return '';

  // 标准格式：直接拼接，不经过 dayjs，避免 dayjs('YYYY-MM-DD') 的 UTC/local 时区偏移
  const m1 = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/);
  if (m1) {
    const [, y, mo, d] = m1;
    const normalized = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
    return isValidCalendarDate(normalized) ? normalized : '';
  }

  // 仅月日：补当前年，直接拼接
  const m2 = s.match(/^(\d{1,2})[-./](\d{1,2})$/);
  if (m2) {
    const year = new Date().getFullYear();
    const [, mo, d] = m2;
    const normalized = `${year}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
    return isValidCalendarDate(normalized) ? normalized : '';
  }

  // 英文月份格式，例如 "Jul 6, 2026" 或 "6 Jul 2026"。
  const monthNames: Record<string, number> = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
    apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
    aug: 8, august: 8, sep: 9, sept: 9, september: 9,
    oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
  };
  const namedMonthFirst = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  const dayFirst = s.match(/^(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/);
  const monthName = (namedMonthFirst?.[1] ?? dayFirst?.[2])?.toLowerCase();
  const month = monthName ? monthNames[monthName] : undefined;
  if (month) {
    const day = Number(namedMonthFirst?.[2] ?? dayFirst?.[1]);
    const year = Number(namedMonthFirst?.[3] ?? dayFirst?.[3]);
    const normalized = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return isValidCalendarDate(normalized) ? normalized : '';
  }
  return '';
}

// ── 批量排期（空降排期机制）────────────────────────────────

/**
 * 对未排期的行批量分配递增日期。
 * 在内存中完成，不修改 store。
 */
export function applyBatchSchedule(rows: ParsedRow[], config: BatchScheduleConfig): ParsedRow[] {
  const start = makeLocalDayjs(config.startDate);
  if (!start.isValid()) return rows;

  let cursor = start;
  let currentDayCount = 0;
  let currentDayDuration = 0;

  return rows.map((r) => {
    // 已有日期且不覆盖 → 跳过
    if (config.onlyEmpty && r.date) return r;
    // 有错误的行不参与排期
    if (r._error && r._error !== '任务名称为空（已忽略）') return r;
    if (!r.title) return r;

    // 跳过周末（makeLocalDayjs 和 .day() 是本地时间，安全取分量）
    while (config.skipWeekend && (cursor.day() === 0 || cursor.day() === 6)) {
      cursor = makeLocalDayjs(addDays(cursor.format('YYYY-MM-DD'), 1));
    }

    const taskDuration = r.duration || 30;

    // 检查是否需要换天
    let needNextDay = false;
    if (config.mode === 'count') {
      if (currentDayCount > 0 && currentDayCount >= config.limit) {
        needNextDay = true;
      }
    } else {
      // 如果这一天已经有任务，且加上当前任务会超限，则换天
      if (currentDayDuration > 0 && currentDayDuration + taskDuration > config.limit) {
        needNextDay = true;
      }
    }

    if (needNextDay) {
      cursor = makeLocalDayjs(addDays(cursor.format('YYYY-MM-DD'), 1));
      while (config.skipWeekend && (cursor.day() === 0 || cursor.day() === 6)) {
        cursor = makeLocalDayjs(addDays(cursor.format('YYYY-MM-DD'), 1));
      }
      currentDayCount = 0;
      currentDayDuration = 0;
    }

    const newDate = `${cursor.year()}-${String(cursor.month() + 1).padStart(2, '0')}-${String(cursor.date()).padStart(2, '0')}`;
    const newRow: ParsedRow = { ...r, date: newDate, dateRaw: newDate };

    // 重新校验（截止日期早于排期的情况）
    if (r.deadline && r.deadline < newDate) {
      newRow._error = '截止日期不能早于排期日期';
    } else if (r._error === '截止日期不能早于排期日期') {
      newRow._error = '';
    }

    currentDayCount++;
    currentDayDuration += taskDuration;

    return newRow;
  });
}

// ── 结构映射：ParsedRow → SmartTaskBlock ─────────────────────

/**
 * 将现有的 SmartTaskBlock 数组反向映射为 ParsedRow 数组，用于批量编辑
 */
export function blocksToRows(blocks: SmartTaskBlock[]): ParsedRow[] {
  const nodes = useGraphStore.getState().nodes;
  return blocks.map((b) => {
    // 简单提取 body 中的文本内容
    const remarkMatch = b.body.match(/<p>(.*?)<\/p>/);
    const remark = remarkMatch ? remarkMatch[1] : b.body.replace(/<[^>]*>?/gm, '');
    
    let graphNodeName = '';
    const graphNodeIds = getValidGraphNodeIds(b.header);
    if (graphNodeIds.length > 0) {
      // 批量编辑时如果绑定了多个节点，用逗号拼接显示名称
      const nodeNames = graphNodeIds.map(id => {
        const node = nodes.find(n => n.id === id);
        return node ? node.name : '';
      }).filter(Boolean);
      graphNodeName = nodeNames.join(', ');
    }

    return {
      _rowId: b.id, // 直接使用 block id，方便后续回写匹配或原样保留
      title: b.header.title,
      tag: b.header.tag || '未分类',
      duration: b.header.duration,
      dateRaw: b.header.date || '',
      date: b.header.date || '',
      deadlineRaw: b.header.deadline || '',
      deadline: b.header.deadline || '',
      complexity: b.header.complexity || 'normal',
      remark: remark,
      graphNodeId: graphNodeIds[0], // 保持向后兼容导出第一条
      graphNodeIds: graphNodeIds,
      graphNodeName: graphNodeName,
      _originalRemark: remark,
      _originalDate: b.header.date || '',
      _taskKind: b.header.taskKind,
      _originalGraphNodeName: graphNodeName,
      _error: '',
    };
  });
}

/**
 * 将清洗后的 ParsedRow 数组映射为 SmartTaskBlock 数组。
 */
export function mapRowsToBlocks(rows: ParsedRow[]): SmartTaskBlock[] {
  const { nodes, addNode } = useGraphStore.getState();
  const blocks: SmartTaskBlock[] = [];
  for (const r of rows) {
    if (!r.title || r._error) continue;
    
    // 如果用户在批量编辑表格里输入了节点名称，尝试匹配或创建
    let finalNodeIds: string[] = [];
    if (r.graphNodeName && r.graphNodeName.trim()) {
      // 支持用逗号或顿号分隔的多个节点
      const names = r.graphNodeName.split(/[,，、]/).map(n => n.trim()).filter(Boolean);
      for (const name of names) {
        const existing = nodes.find(n => n.name.toLowerCase() === name.toLowerCase());
        if (existing) {
          finalNodeIds.push(existing.id);
        } else {
          const newNode = addNode(name);
          finalNodeIds.push(newNode.id);
        }
      }
    } else if (!r.graphNodeName) {
      finalNodeIds = []; // 用户清空了单元格，解绑节点
    }

    blocks.push({
      type: 'smart-task',
      id: genBlockId(),
      header: {
        title: r.title,
        tag: r.tag,
        tagColor: getTagColor(r.tag),
        date: r.date || undefined,
        deadline: r.deadline || undefined,
        duration: r.duration,
        isCompleted: false,
        complexity: r.complexity,
        graphNodeId: finalNodeIds[0],
        graphNodeIds: finalNodeIds,
        autoSyncEbb: true,
      },
      body: r.remark ? `<p>${escapeHtml(r.remark)}</p>` : '',
    });
  }
  return blocks;
}

/**
 * Applies the editable batch-table fields while retaining each existing block's
 * identity, rich-text body, and hidden header metadata.
 */
export function mergeBatchEditRows(rows: ParsedRow[], existingBlocks: SmartTaskBlock[]): SmartTaskBlock[] {
  const existingById = new Map(existingBlocks.map((block) => [block.id, block]));
  const graphStore = useGraphStore.getState();
  const availableNodes = [...graphStore.nodes];
  const merged: SmartTaskBlock[] = [];

  for (const row of rows) {
    if (!row.title || row._error) continue;

    const existing = existingById.get(row._rowId);
    if (!existing) {
      merged.push(...mapRowsToBlocks([row]));
      continue;
    }

    const graphNodeIds = row.graphNodeName === row._originalGraphNodeName
      ? getValidGraphNodeIds(existing.header)
      : resolveGraphNodeIds(row.graphNodeName, availableNodes, graphStore.addNode);
    const body = row.remark === row._originalRemark
      ? existing.body
      : row.remark ? `<p>${escapeHtml(row.remark)}</p>` : '';

    const requestedDate = row.date === row._originalDate
      ? existing.header.date
      : row.date || undefined;
    const protectedDate = isQuantityTask(existing.header)
      ? requestedDate || existing.header.date
      : requestedDate;

    merged.push({
      ...existing,
      header: {
        ...existing.header,
        title: row.title,
        tag: row.tag,
        tagColor: row.tag === existing.header.tag ? existing.header.tagColor : getTagColor(row.tag),
        date: protectedDate,
        deadline: row.deadline || undefined,
        duration: row.duration,
        complexity: row.complexity,
        graphNodeId: graphNodeIds[0],
        graphNodeIds,
      },
      body,
    });
  }

  return merged;
}

const batchEditFields = [
  ['title', ['title']],
  ['tag', ['tag', 'tagColor']],
  ['date', ['date']],
  ['deadline', ['deadline']],
  ['duration', ['duration']],
  ['complexity', ['complexity']],
  ['graphNodeName', ['graphNodeId', 'graphNodeIds']],
  ['remark', []],
] as const;

export function mergeConcurrentBatchEdit(
  rows: ParsedRow[],
  baselineRows: ParsedRow[],
  baselineBlocks: SmartTaskBlock[],
  currentBlocks: Block[],
): Block[] {
  const baselineById = new Map(baselineBlocks.map((block) => [block.id, block]));
  const rowsById = new Map(rows.map((row) => [row._rowId, row]));
  const currentSmart = currentBlocks.filter((block): block is SmartTaskBlock => block.type === 'smart-task');
  const currentById = new Map(currentSmart.map((block) => [block.id, block]));
  const deleted = new Set<string>();
  const changes = new Map<string, (typeof batchEditFields)[number][]>();
  const changedRows: ParsedRow[] = [];
  const conflict = (block: SmartTaskBlock) => new Error(`“${block.header.title}”已在其他位置修改，请重新打开表格后再试。`);
  for (const initial of baselineRows) {
    const id = initial._rowId;
    const before = baselineById.get(id);
    if (!before) continue;
    const current = currentById.get(id);
    const row = rowsById.get(id);
    if (!row) {
      if (current && JSON.stringify(current) !== JSON.stringify(before)) throw conflict(before);
      deleted.add(id);
      continue;
    }
    if (!row.title || row._error) throw new Error(`请修正“${before.header.title}”这一行，或使用删除按钮移除任务。`);
    const fields = batchEditFields.filter(([field]) => row[field] !== initial[field]);
    if (!fields.length) continue;
    if (!current || fields.some(([field, keys]) => field === 'remark'
      ? current.body !== before.body
      : keys.some((key) => JSON.stringify(current.header[key]) !== JSON.stringify(before.header[key])))) {
      throw conflict(before);
    }
    const editsDate = fields.some(([field]) => field === 'date');
    const editsDeadline = fields.some(([field]) => field === 'deadline');
    const date = editsDate ? row.date : current.header.date;
    const deadline = editsDeadline ? row.deadline : current.header.deadline;
    if ((editsDate || editsDeadline) && date && deadline && deadline < date) {
      throw new Error(`“${current.header.title}”的截止日期不能早于最新的排期日期，请检查后重试。`);
    }
    changes.set(id, fields);
    changedRows.push(row);
  }
  const edited = mergeBatchEditRows(changedRows, currentSmart);
  const editedById = new Map(edited.map((block) => [block.id, block]));
  const merged = currentBlocks.flatMap<Block>((block) => {
    if (deleted.has(block.id)) return [];
    const next = editedById.get(block.id);
    if (block.type !== 'smart-task' || !next) return [block];
    const header = { ...block.header };
    let body = block.body;
    for (const [field, keys] of changes.get(block.id) ?? []) {
      if (field === 'remark') body = next.body;
      for (const key of keys) Object.assign(header, { [key]: next.header[key] });
    }
    return [{ ...block, header, body }];
  });
  return [...merged, ...mapRowsToBlocks(rows.filter((row) => !baselineById.has(row._rowId) && row.title && !row._error))];
}

function resolveGraphNodeIds(
  graphNodeName: string | undefined,
  availableNodes: ReturnType<typeof useGraphStore.getState>['nodes'],
  addNode: ReturnType<typeof useGraphStore.getState>['addNode'],
): string[] {
  const names = (graphNodeName ?? '')
    .split(/[,，、]/)
    .map((name) => name.trim())
    .filter(Boolean);
  const nodeIds: string[] = [];

  for (const name of names) {
    let node = availableNodes.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (!node) {
      node = addNode(name);
      availableNodes.push(node);
    }
    if (!nodeIds.includes(node.id)) nodeIds.push(node.id);
  }

  return nodeIds;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ── 计算任务的日期范围（用于新建/更新父任务）──────────────────

/**
 * 根据导入的 blocks 与现有 task 的 start/end，计算合并后的日期范围。
 */
export function computeTaskDateRange(task: Task, newBlocks: SmartTaskBlock[]): { start: string; end: string } {
  const dates: string[] = [task.start, task.end];
  for (const b of newBlocks) {
    if (b.header.date) dates.push(b.header.date);
    if (b.header.deadline) dates.push(b.header.deadline);
  }
  const valid = dates.filter(Boolean).sort();
  if (valid.length === 0) {
    const today = formatDateLocal(new Date());
    return { start: today, end: today };
  }
  return { start: valid[0], end: valid[valid.length - 1] };
}

// ── 校验工具 ────────────────────────────────────────────────

/** 统计有效行数（可导入）与错误行数 */
export function summarizeRows(rows: ParsedRow[]): {
  total: number;
  valid: number;
  errors: number;
  empty: number;
} {
  let valid = 0, errors = 0, empty = 0;
  for (const r of rows) {
    if (!r.title) { empty++; continue; }
    if (r._error) errors++;
    else valid++;
  }
  return { total: rows.length, valid, errors, empty };
}
