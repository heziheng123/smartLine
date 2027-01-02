import type { WorkspaceAuditFinding, WorkspaceAuditReport } from '@/services/workspaceAuditCore';

const LOCATIONS: Record<string, string> = {
  'timeline.tasks': '项目规划 · 项目',
  'timeline.groups': '项目规划 · 项目分组',
  'timeline.groupChildren': '项目规划 · 分组内项目',
  'timeline.blocks': '项目规划 · 项目任务',
  'timeline.notes': '时间轴 · 便签',
  'timeline.milestones': '时间轴 · 里程碑',
  'timeline.lifeStages': '时间轴 · 人生阶段',
  'ebb.reviewTasks': 'EBB 复习 · 复习轮次',
  'ebb.inboxItems': 'EBB 复习 · 收件箱',
  'ebb.outlineNodes': 'EBB 复习 · 大纲',
  'graph.nodes': '知识大盘 · 知识节点',
  'daily.schedules': '每日安排',
  'daily.scheduleEntries': '每日安排 · 日程条目',
};

const PROBLEMS: Record<string, string> = {
  'missing-reference': '找不到关联记录',
  'missing-id': '记录缺少编号',
  'duplicate-id': '记录编号重复',
  'invalid-backup': '数据格式校验失败',
  'd1-row-limit': '记录体积超限',
  'large-entity': '记录体积较大',
  'health-check': '数据检查提示',
};

function locationFor(collection?: string): string {
  if (!collection) return '工作区';
  return LOCATIONS[collection] ?? (collection.startsWith('lifeMap') ? '人生地图' : collection);
}

function nextStepFor(finding: WorkspaceAuditFinding): string | undefined {
  if (finding.missingReference) {
    return `打开对应记录，检查关联。可以重新选择现有${finding.missingReference.name}，或从备份中找回原记录。`;
  }
  if (finding.code === 'duplicate-id' || finding.code === 'missing-id' || finding.code === 'invalid-backup') {
    return '先导出备份和盘点报告，保留原记录供核对。';
  }
  if (finding.code === 'large-entity' || finding.code === 'd1-row-limit') {
    return '检查这条记录里的大段内容或附件，备份后可尝试拆分。';
  }
  return undefined;
}

export function WorkspaceAuditFindings({ report, findings }: {
  report: WorkspaceAuditReport;
  findings: WorkspaceAuditFinding[];
}) {
  return <ul className="tl-sync-audit-list" aria-label="数据校验明细">
    {findings.map((finding, index) => {
      const reference = finding.missingReference;
      const duplicates = finding.code === 'duplicate-id' && finding.collection
        ? report.collections[finding.collection]?.duplicateIds : undefined;
      const nextStep = nextStepFor(finding);
      return <li key={`${finding.code}:${finding.collection ?? ''}:${finding.entityId ?? ''}:${index}`}>
        <strong>{locationFor(finding.collection)} · {PROBLEMS[finding.code] ?? '数据检查'}</strong>
        <p>{reference && finding.entityName
          ? `「${finding.entityName}」关联的${reference.name}已找不到。`
          : finding.message}</p>
        {reference && <small>记录编号 {finding.entityId} · 缺失关联编号 {reference.id}</small>}
        {duplicates && duplicates.length > 0 && <details>
          <summary>查看重复编号</summary>
          <ul>{duplicates.map((id) => <li key={id}>{id}</li>)}</ul>
        </details>}
        {nextStep && <small>{nextStep}</small>}
      </li>;
    })}
  </ul>;
}
