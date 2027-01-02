/**
 * Capacity probe for the unified Liveblocks room (step 0 of the sync plan).
 *
 * Liveblocks caps a single LiveObject at 2 MB (keys + values) and a room at
 * 10 MB. The unified root holds every workspace field plus every
 * `workspace-entity:*` record plus the `groups[].children` compatibility copy,
 * so this script measures what the real layout costs at different workspace
 * sizes and where the 2 MB line falls.
 *
 * Usage: npx tsx scripts/workspace-capacity-probe.ts
 */
import { buildWorkspaceEntityInitializationWrites, encodeWorkspaceStorageFields, estimateWorkspaceRootBytes } from '../src/services/workspaceEntityStorage.ts';
import { WORKSPACE_ENTITY_STORAGE_VERSION } from '../src/services/workspaceEntityStorage.ts';

const ROOT_LIMIT = 2 * 1024 * 1024;

function makeBlock(taskIndex: number, blockIndex: number, chars: number) {
  const isTask = blockIndex % 2 === 1;
  return {
    id: `blk-${taskIndex}-${blockIndex}`,
    type: isTask ? 'smart-task' : 'text',
    content: '这是用于容量评估的示例正文内容。'.repeat(Math.ceil(chars / 15)).slice(0, chars),
    ...(isTask
      ? {
        header: {
          id: `h-${taskIndex}-${blockIndex}`,
          name: `子任务 ${taskIndex}-${blockIndex}`,
          date: '2026-03-01',
          done: false,
          autoSyncEbb: true,
        },
      }
      : {}),
  };
}

function makeWorkspace(taskCount: number, blocksPerTask: number, blockChars: number) {
  const tasks = Array.from({ length: taskCount }, (_, i) => ({
    id: `task-${i}`,
    name: `项目 ${i}`,
    start: '2026-01-01',
    end: '2026-06-30',
    color: '#DBEAFE',
    groupId: `g-${i % 20}`,
    blocks: Array.from({ length: blocksPerTask }, (_, b) => makeBlock(i, b, blockChars)),
  }));
  const groups = Array.from({ length: Math.min(20, Math.max(1, Math.ceil(taskCount / 10))) }, (_, g) => ({
    id: `g-${g}`,
    name: `分组 ${g}`,
    start: '2026-01-01',
    end: '2026-06-30',
    color: '#EEEEEE',
    autoDate: true,
    // Compatibility copy: each grouped task is stored a second time here.
    children: tasks.filter((task) => task.groupId === `g-${g}`),
  }));
  return { tasks, groups };
}

function bytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : new TextEncoder().encode(serialized).length;
}

function measure(taskCount: number, blocksPerTask: number, blockChars: number) {
  const { tasks, groups } = makeWorkspace(taskCount, blocksPerTask, blockChars);
  const logicalFields: Record<string, unknown> = {
    tasks,
    groups,
    notes: [],
    milestones: [],
    lifeStages: [],
    schedules: {},
    nodes: [],
    reviewTasks: [],
    inboxItems: [],
    outlineNodes: [],
    ebbSettings: {},
  };
  // Schema 12 stores groups[].children as `{ id }` references in both the
  // top-level field and the entity sidecar; the logical workspace still holds
  // full child copies.
  const fields = encodeWorkspaceStorageFields(logicalFields);
  const topLevel = bytes(fields);
  const legacyChildrenBytes = groups.reduce((sum, group) => sum + bytes(group.children), 0);
  const sidecar = buildWorkspaceEntityInitializationWrites(logicalFields, 'capacity-probe');
  const sidecarBytes = estimateWorkspaceRootBytes(sidecar);
  const root = {
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    ...fields,
    ...sidecar,
  };
  const rootBytes = estimateWorkspaceRootBytes(root);
  return {
    taskCount,
    blocksPerTask,
    blockChars,
    topLevel,
    legacyChildrenBytes,
    sidecarBytes,
    rootBytes,
    tasksOnly: bytes(tasks),
  };
}

function mb(value: number): string {
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}

function padded(value: string, width: number): string {
  return value.padEnd(width, ' ');
}

const scenarios = [
  { label: '3 块/项目 · 120 字正文', blocks: 3, chars: 120 },
  { label: '4 块/项目 · 200 字正文', blocks: 4, chars: 200 },
];

console.log('Liveblocks 限制：单个 LiveObject 2 MB / 单个房间 10 MB');
console.log('当前房间布局（schema 12）= 顶层字段（groups.children 为 {id} 引用）+ workspace-entity:* 侧车（同样为引用）\n');

for (const scenario of scenarios) {
  console.log(`== ${scenario.label} ==`);
  console.log(`${padded('项目数', 10)}${padded('tasks 字段', 16)}${padded('实体侧车', 16)}${padded('根对象合计', 16)}判定`);
  let lastFit = 0;
  for (const taskCount of [50, 100, 150, 200, 300, 400, 500, 800, 1200]) {
    const result = measure(taskCount, scenario.blocks, scenario.chars);
    const fit = result.rootBytes <= ROOT_LIMIT;
    if (fit) lastFit = taskCount;
    console.log(
      padded(String(taskCount), 10)
      + padded(mb(result.tasksOnly), 16)
      + padded(mb(result.sidecarBytes), 16)
      + padded(mb(result.rootBytes), 16)
      + (fit ? '≤ 2MB 可写入' : '> 2MB 超限'),
    );
  }
  const dupRatio = (() => {
    const sample = measure(300, scenario.blocks, scenario.chars);
    const unique = sample.tasksOnly;
    const total = sample.rootBytes;
    return total > 0 ? Math.round((1 - unique / total) * 100) : 0;
  })();
  console.log(`→ 约 ${lastFit} 个以内项目可完整写入根对象；剩余重复（顶层 tasks 与实体侧车各存一份）约占根对象 ${dupRatio}%\n`);
  console.log(`   房间 10 MB 上限对应的项目数约为 2 MB 上限的 5 倍（但受根 LiveObject 2 MB 硬限约束，实际卡在 2 MB）。\n`);
}

const first = measure(300, 4, 200);
console.log('本例 300 项目 / 4 块 / 200 字：');
console.log(`  仅 tasks 字段  ${mb(first.tasksOnly)}`);
console.log(`  旧版 groups.children 完整副本（已去除）  ${mb(first.legacyChildrenBytes)}`);
console.log(`  实体侧车（顶层 tasks + 侧车各一份）  ${mb(first.sidecarBytes)}`);
console.log(`  根对象合计（= 房间实际占用）  ${mb(first.rootBytes)} / 2 MB`);
