/**
 * Sync hot-path performance baseline (step 5 of the plan).
 *
 * Builds synthetic workspaces (100, 600 and 1500 projects by default), then
 * times the exact functions that sit on the enqueue + flush critical path.
 * Each measurement has a threshold; a regression (e.g. reintroducing
 * full-payload canonical comparisons) fails the command with exit code 1 so
 * CI can gate on it.
 *
 * Usage: npm run test:perf:sync   (or: npx tsx scripts/sync-perf-baseline.ts)
 * PERF_N=600 overrides the dataset sizes (comma-separated values allowed).
 */
import { workspaceValuesEqual, mergeWorkspaceFieldChanges } from '../src/services/workspaceSyncCore.ts';
import {
  buildWorkspaceEntityWrites,
  estimateWorkspaceRootBytes,
  materializeWorkspaceEntityRoot,
  WORKSPACE_ENTITY_STORAGE_VERSION,
} from '../src/services/workspaceEntityStorage.ts';
import { timelineBlocksHaveStructuralIssue } from '../src/services/workspaceTimelineRepair.ts';

const SIZES = (process.env.PERF_N ?? '100,600,1500')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
if (SIZES.length === 0) throw new Error('PERF_N 必须包含至少一个正整数。');
const BLOCKS = Number(process.env.PERF_BLOCKS ?? 8);
const CHARS = Number(process.env.PERF_CHARS ?? 300);
const RUNS = 3;

function makeBlock(taskIndex: number, blockIndex: number) {
  return {
    id: `blk-${taskIndex}-${blockIndex}`,
    type: blockIndex % 2 === 0 ? 'text' : 'smart-task',
    content: '这是同步性能基线使用的示例正文内容。'.repeat(Math.ceil(CHARS / 17)).slice(0, CHARS),
    ...(blockIndex % 2 === 0 ? {} : { header: { id: `h-${taskIndex}-${blockIndex}`, name: `子任务 ${taskIndex}-${blockIndex}`, date: '2026-03-01', done: false, autoSyncEbb: true } }),
  };
}

function makeDataset(N: number) {
  const tasks: Array<Record<string, unknown>> = Array.from({ length: N }, (_, i) => ({
    id: `task-${i}`,
    name: `项目 ${i}`,
    start: '2026-01-01',
    end: '2026-06-30',
    color: '#DBEAFE',
    groupId: `g-${i % 20}`,
    blocks: Array.from({ length: BLOCKS }, (_, b) => makeBlock(i, b)),
  }));
  const groups: Array<Record<string, unknown>> = Array.from({ length: 20 }, (_, g) => ({
    id: `g-${g}`,
    name: `分组 ${g}`,
    autoDate: true,
    children: tasks.filter((task) => task.groupId === `g-${g}`),
  }));
  return { tasks, groups, base: { tasks, groups } };
}

interface Measurement {
  name: string;
  ms: number;
  budgetMs: number;
}

function runSize(N: number): { failed: number; output: string[] } {
  const { tasks, groups, base } = makeDataset(N);
  const results: Measurement[] = [];

  function timed(name: string, budgetMs: number, fn: () => unknown): void {
    // Warm up once so module init / JIT is not counted, then take the median
    // of three runs so one GC pause cannot fail the gate on a slow CI runner.
    fn();
    const samples: number[] = [];
    for (let run = 0; run < RUNS; run += 1) {
      const start = performance.now();
      fn();
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    results.push({ name, ms: samples[Math.floor(RUNS / 2)]!, budgetMs });
  }

  // 1. Identity short-circuit must not copy or serialize the payload.
  timed(`workspaceValuesEqual(同引用 ${N} 项目)`, 5, () => {
    if (!workspaceValuesEqual(tasks, tasks)) throw new Error('equal failed');
  });

  // 2. A one-entity edit into an empty queue must stay proportional to the change,
  //    not the full workspace (the old path spent ~330ms per enqueue).
  const edited = { tasks: tasks.map((task, i) => (i === 0 ? { ...task, name: `${task.name}!` } : task)) };
  timed('入队合并：单实体编辑', 40, () => mergeWorkspaceFieldChanges(edited, base, {}));

  // 3. Deleting 80% of projects must not trigger canonicalized full comparison.
  const kept = tasks.filter((_, i) => i % 5 === 0);
  timed('入队合并：删除 80% 项目', 60, () => mergeWorkspaceFieldChanges({ tasks: kept }, base, {}));

  // 4. Flush repair screen is structural only (no per-block hashing).
  const backup = { timeline: { tasks, groups, notes: [], milestones: [], lifeStages: [] } } as unknown as Parameters<typeof timelineBlocksHaveStructuralIssue>[0];
  timed(`flush 结构检查（${N * BLOCKS} 块）`, 120, () => {
    if (timelineBlocksHaveStructuralIssue(backup)) throw new Error('unexpected repair');
  });

  // 5. Entity projection + writes on a large deletion stay linear.
  const rootBefore = {
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    ...base,
  };
  timed('实体差异写入（删除 80%）', 250, () => buildWorkspaceEntityWrites(rootBefore, { tasks: kept }, 'perf'));
  timed(`实体投影物化（${N} 项目）`, 150, () => materializeWorkspaceEntityRoot(rootBefore));

  // 6. Capacity probe over the real root stays fast enough for the guard path.
  // The synthetic root intentionally exceeds the 2 MB room budget (about 23 MB
  // at 1500 projects), so the serialization budget scales with dataset size.
  timed('根容量估算', Math.max(120, Math.round(N * 0.3)), () => estimateWorkspaceRootBytes(rootBefore));

  const output = [
    `\n数据集：${N} 项目 × ${BLOCKS} 块 × ${CHARS} 字（根对象 ${(estimateWorkspaceRootBytes(rootBefore) / 1024 / 1024).toFixed(2)} MB）`,
  ];
  let failed = 0;
  for (const item of results) {
    const ok = item.ms <= item.budgetMs;
    if (!ok) failed += 1;
    output.push(`${ok ? 'PASS' : 'FAIL'}  ${item.name.padEnd(32, ' ')} ${item.ms.toFixed(1).padStart(8, ' ')} ms  (预算 ${item.budgetMs} ms)`);
  }
  return { failed, output };
}

let failures = 0;
for (const size of SIZES) {
  const { failed, output } = runSize(size);
  failures += failed;
  console.log(output.join('\n'));
}
if (failures > 0) {
  console.error(`\n${failures} 项超出性能预算，请检查同步热路径是否退化。`);
  process.exit(1);
}
console.log('\n全部通过。');
