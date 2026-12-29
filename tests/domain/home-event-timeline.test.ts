import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TimeBlock } from '../../src/components/dailySchedule/types';
import { buildHomeEventTimeline } from '../../src/domain/homeEventTimeline';

function event(id: string, startTime: string, endTime: string): TimeBlock {
  return { id, sourceId: id, name: id, source: 'free', startTime, endTime, event: {} };
}

test('home timeline keeps exact event and current minutes and pads the visible range', () => {
  const timeline = buildHomeEventTimeline([
    event('exam', '09:00', '11:00'), event('meeting', '13:30', '17:00'),
  ], '08:25');
  assert.deepEqual(timeline?.ticks, [480, 600, 720, 840, 960, 1080]);
  assert.equal(timeline?.now, 505);
  assert.deepEqual(timeline?.placements.map(({ start, end }) => [start, end]), [[540, 660], [810, 1020]]);
});

test('home timeline reuses freed lanes and resets lane width for distant events', () => {
  const timeline = buildHomeEventTimeline([
    event('end-of-day', '23:10', '23:59'),
    event('long', '09:00', '11:00'),
    event('first', '09:30', '10:00'),
    event('adjacent', '10:00', '11:30'),
    event('separate', '11:30', '12:30'),
  ], '00:03');
  assert.deepEqual(timeline?.placements.map(({ event: block, lane, laneCount }) => [block.id, lane, laneCount]), [
    ['long', 0, 2], ['first', 1, 2], ['adjacent', 1, 2], ['separate', 0, 1], ['end-of-day', 0, 1],
  ]);
  assert.equal(timeline?.start, 0);
  assert.equal(timeline?.end, 1440);
  assert.equal(buildHomeEventTimeline([], '00:03'), null);
});
