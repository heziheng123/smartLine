import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildHomeAgenda, groupScheduleEvents, nextHomeEvent } from '../../src/domain/homeAgenda';
import { DEFAULT_TIME_SLOT_CONFIGS, type TimeBlock } from '../../src/components/dailySchedule/types';
import { fixedEventMinutesInSlot } from '../../src/components/dailySchedule/conversion';
import type { SmartTaskBlock, Task } from '../../src/types';
import { buildWorkspaceEntityWrites, materializeWorkspaceEntityRoot, WORKSPACE_ENTITY_STORAGE_VERSION } from '../../src/services/workspaceEntityStorage';

const date = '2026-12-30';
const exam: TimeBlock = {
  id: 'exam', sourceId: 'exam', source: 'free', name: '考试', startTime: '09:00', endTime: '11:00',
  event: { location: '302' },
};

test('home uses single-day time boundaries and reserves only the occupied part of a slot', () => {
  assert.deepEqual(nextHomeEvent([exam], '08:59'), { event: exam, ongoing: false });
  assert.deepEqual(nextHomeEvent([exam], '09:00'), { event: exam, ongoing: true });
  assert.deepEqual(nextHomeEvent([exam], '11:00'), { event: undefined, ongoing: false });
  const extending = { ...exam, id: 'extension', startTime: '10:00', endTime: '13:00' };
  assert.equal(fixedEventMinutesInSlot([exam, extending], DEFAULT_TIME_SLOT_CONFIGS[0]), 180);
  assert.equal(fixedEventMinutesInSlot([exam, extending], DEFAULT_TIME_SLOT_CONFIGS[1]), 60);
});

test('an event appears once, by its start time, including outside custom slots', () => {
  const spanning = { ...exam, startTime: '11:00', endTime: '13:00' };
  const outside = { ...exam, id: 'early', startTime: '05:00', endTime: '07:00' };
  const afternoon = { ...exam, id: 'later', startTime: '12:00', endTime: '13:00' };
  const task = { ...exam, id: 'task', event: undefined };
  assert.deepEqual(groupScheduleEvents({ date, items: [], blocks: [afternoon, spanning, outside, task] }, DEFAULT_TIME_SLOT_CONFIGS), {
    morning: [spanning], afternoon: [afternoon], evening: [], outside: [outside],
  });
});

test('home deduplicates project placements, keeps events outside completion counts, and crosses year boundaries', () => {
  const block: SmartTaskBlock = {
    type: 'smart-task', id: 'item', body: '',
    header: { title: '整理错题', date, tag: '默认', tagColor: '#555555', isCompleted: false, autoSyncEbb: false, duration: 30 },
  };
  const project: Task = {
    id: 'project', name: '学习', start: date, end: date,
    blocks: [block, { ...block, id: 'frozen', header: { ...block.header, deadline: '2026-12-28', frozenAt: '2026-12-30' } }],
  };
  const timedTask = {
    id: 'time', sourceId: 'project-blk:project::item', source: 'project' as const,
    name: '整理错题', startTime: '13:00', endTime: '13:30',
  };
  const agenda = buildHomeAgenda({
    date, tasks: [project], reviews: [], archivedNodeIds: new Set(), slots: DEFAULT_TIME_SLOT_CONFIGS,
    milestones: [{ id: 'print', name: '打印截止', date: '2027-01-06' }, { id: 'later', name: '下周', date: '2027-01-07' }],
    schedules: { [date]: { date, blocks: [exam, timedTask], items: [{
      id: 'slot', sourceId: 'project-blk:project-item', name: '整理错题', source: 'project', timeSlot: 'afternoon', order: 0,
    }] } },
  });
  assert.deepEqual(agenda.tasks.map((task) => [task.title, task.placementLabel]), [['整理错题', '13:00–13:30']]);
  assert.deepEqual(agenda.events, [exam]);
  assert.deepEqual(agenda.attention.map((item) => item.block.id), ['frozen']);
  assert.deepEqual(agenda.upcoming.map((event) => event.date), ['2027-01-06']);
});

test('fixed event metadata survives workspace entity synchronization', () => {
  const fields = { schedules: { [date]: { date, items: [], blocks: [exam] } } };
  const sidecar = buildWorkspaceEntityWrites({}, fields, 'event-write');
  const cloudProjection = materializeWorkspaceEntityRoot({
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    ...sidecar,
  });
  assert.deepEqual(cloudProjection.schedules, fields.schedules);
});

test('browsing a future day keeps today-specific attention and upcoming dates anchored to today', () => {
  const tomorrow = '2026-12-31';
  const nextWeek = '2027-01-06';
  const task: Task = {
    id: 'project', name: '学习', start: date, end: tomorrow,
    blocks: [
      { type: 'smart-task', id: 'today-due', body: '', header: {
        title: '今天到期', deadline: date, tag: '默认', tagColor: '#555555', isCompleted: false, duration: 30,
      } },
      { type: 'smart-task', id: 'tomorrow-due', body: '', header: {
        title: '明天到期', deadline: tomorrow, tag: '默认', tagColor: '#555555', isCompleted: false, duration: 30,
      } },
    ],
  };
  const agenda = buildHomeAgenda({
    date: tomorrow, today: date, tasks: [task], archivedNodeIds: new Set(), slots: DEFAULT_TIME_SLOT_CONFIGS,
    schedules: {
      [tomorrow]: { date: tomorrow, items: [], blocks: [exam] },
      [date]: { date, items: [{
        id: 'old-slot', sourceId: 'project-blk:project::tomorrow-due', name: '明天到期', source: 'project',
        timeSlot: 'afternoon', order: 0, duration: 10,
      }], blocks: [{
        id: 'planned', sourceId: 'project-blk:project::tomorrow-due', name: '明天到期', source: 'project',
        startTime: '14:00', endTime: '14:10',
      }] },
    },
    reviews: [{ id: 'overdue', topicName: '逾期复习', dueDate: '2026-12-29', roundOrder: 1, isCompleted: false }],
    milestones: [{ id: 'deadline', name: '提交材料', date: nextWeek }],
  });
  assert.deepEqual(agenda.attention.map(({ block }) => block.id), ['today-due']);
  assert.deepEqual(agenda.deadlineGuidance.map(({ block, suggestedMinutes, plannedMinutes }) => [block.id, suggestedMinutes, plannedMinutes]), [
    ['today-due', 30, 0], ['tomorrow-due', 15, 10],
  ]);
  assert.deepEqual(agenda.tasks.map(({ title }) => title), ['明天到期']);
  assert.deepEqual(agenda.events, [exam]);
  assert.deepEqual(agenda.upcoming.map((entry) => entry.date), [tomorrow, nextWeek]);
});
