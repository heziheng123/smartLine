import { useEffect, useState } from 'react';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import type { TimeBlock } from '@/components/dailySchedule/types';
import { calendarDay } from '@/domain/calendarEvents';
import { openDailyDate } from '@/services/actionBridge';
import { addDays, formatDateLocal } from '@/utils/dateSafe';

const REMINDER_KEY = 'smartline-delivered-calendar-reminders';
const GRACE_MS = 5 * 60_000;
const deliveredInTab = new Map<string, number>();

interface Reminder {
  date: string;
  event: TimeBlock;
  key: string;
  due: number;
}

function dueReminders(now: number): Reminder[] {
  const { schedules, isHydrated } = useDailyScheduleStore.getState();
  if (!isHydrated) return [];
  const today = formatDateLocal(new Date(now));
  return [-1, 0, 1, 2].flatMap((offset) => {
    const date = addDays(today, offset);
    return calendarDay(schedules, date).blocks.flatMap((event) => {
      const minutes = event.event?.reminderMinutes;
      if (minutes === undefined) return [];
      const start = new Date(`${date}T${event.startTime}:00`).getTime();
      const due = start - minutes * 60_000;
      if (due > now || due < now - GRACE_MS || !Number.isFinite(due)) return [];
      return [{ date, event, due, key: JSON.stringify([event.id, date, due]) }];
    });
  });
}

function claimReminders(now: number) {
  const due = dueReminders(now);
  if (!due.length) return [];
  let saved: Record<string, number> = {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(REMINDER_KEY) ?? '{}');
    if (parsed && typeof parsed === 'object') saved = parsed as Record<string, number>;
  } catch { /* use the in-memory ledger */ }
  const fresh = due.filter(({ key }) => !deliveredInTab.has(key) && !saved[key]);
  if (!fresh.length) return [];
  for (const [key, timestamp] of deliveredInTab) {
    if (timestamp < now - GRACE_MS) deliveredInTab.delete(key);
  }
  for (const { key, due } of fresh) deliveredInTab.set(key, due);
  try {
    localStorage.setItem(REMINDER_KEY, JSON.stringify(Object.fromEntries([
      ...Object.entries(saved).filter(([, timestamp]) => timestamp >= now - GRACE_MS), ...deliveredInTab,
    ])));
  } catch { /* reminders can still be delivered in this tab */ }
  return fresh;
}

async function sendSystemNotification({ date, event, key }: Reminder) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const options = { body: `${date} ${event.startTime}${event.event?.location ? ` · ${event.event.location}` : ''}`, tag: key };
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration?.active) {
      await registration.showNotification(event.name, options);
    } else {
      const notification = new Notification(event.name, options);
      notification.onclick = () => {
        window.focus();
        openDailyDate(date, { eventId: event.id });
        notification.close();
      };
    }
  } catch { /* the in-app reminder is already visible */ }
}

export default function CalendarReminders() {
  const [notices, setNotices] = useState<Reminder[]>([]);
  useEffect(() => {
    let disposed = false;
    const check = () => {
      const claim = () => disposed ? [] : claimReminders(Date.now());
      const delivery: Promise<Reminder[]> = navigator.locks
        ? navigator.locks.request(REMINDER_KEY, claim).catch(claim) : Promise.resolve().then(claim);
      void delivery.then((fresh) => {
        if (disposed || !fresh.length) return;
        setNotices((current) => [...current, ...fresh]);
        fresh.forEach((reminder) => void sendSystemNotification(reminder));
      });
    };
    check();
    const timer = window.setInterval(check, 10_000);
    const unsubscribe = useDailyScheduleStore.subscribe((current, previous) => {
      if (current.schedules !== previous.schedules || current.isHydrated !== previous.isHydrated) check();
    });
    document.addEventListener('visibilitychange', check);
    return () => {
      disposed = true;
      clearInterval(timer);
      unsubscribe();
      document.removeEventListener('visibilitychange', check);
    };
  }, []);

  if (!notices.length) return null;
  const reminder = notices[0];
  const dismiss = () => setNotices((current) => current.slice(1));
  return <div className="tl-sync-warning" role="status">
    <span>日程提醒 · {reminder.event.name} · {reminder.event.startTime}{notices.length > 1 ? `（另有 ${notices.length - 1} 条）` : ''}</span>
    <button type="button" onClick={() => {
      openDailyDate(reminder.date, { eventId: reminder.event.id });
      dismiss();
    }}>查看事件</button>
    <button type="button" onClick={dismiss} aria-label="关闭日程提醒">×</button>
  </div>;
}
