import { CalendarClock, ChevronRight } from 'lucide-react';
import type { TimeBlock } from '@/components/dailySchedule/types';
import styles from './HomeView.module.css';

export default function ScheduleEventRows({ events, onSelect }: {
  events: TimeBlock[];
  onSelect: (id: string) => void;
}) {
  if (events.length === 0) return null;
  return <ul className={styles.scheduleEvents} aria-label="固定事件">
    {events.map((event) => <li key={event.id}>
      <button type="button" onClick={() => onSelect(event.id)} aria-label={`定位固定事件：${event.name}`}>
        <CalendarClock size={15} aria-hidden="true" />
        <span className={styles.scheduleEventTitle}><strong>{event.name}</strong>
          <span><time dateTime={event.startTime}>{event.startTime}</time>–<time dateTime={event.endTime}>{event.endTime}</time>
            {event.event?.location && ` · ${event.event.location}`}</span>
        </span>
        <ChevronRight size={15} aria-hidden="true" />
      </button>
    </li>)}
  </ul>;
}
