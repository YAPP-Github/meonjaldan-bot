import type { CalendarEvent } from './notion';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

/** 지금 KST 날짜 YYYY-MM-DD */
export function kstToday(now: Date = new Date()): string {
  return new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 지금 KST 시(0~23) */
export function kstHour(now: Date = new Date()): number {
  return new Date(now.getTime() + KST_OFFSET_MS).getUTCHours();
}

const toUtc = (date: string) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10));

export function addDays(date: string, days: number): string {
  return new Date(toUtc(date) + days * 86_400_000).toISOString().slice(0, 10);
}

/** 0=일 … 6=토 */
export function weekday(date: string): number {
  return new Date(toUtc(date)).getUTCDay();
}

export function daysBetween(from: string, to: string): number {
  return Math.round((toUtc(to) - toUtc(from)) / 86_400_000);
}

/** 12/8 (화) */
export function shortDate(date: string): string {
  return `${+date.slice(5, 7)}/${+date.slice(8, 10)} (${WEEKDAYS[weekday(date)]})`;
}

export function dDay(today: string, date: string): string {
  const n = daysBetween(today, date);
  return n === 0 ? 'D-Day' : n > 0 ? `D-${n}` : `D+${-n}`;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** • *12/8 (화) 19:00* <노션|정기회의 ①> `태그` · D-2 */
export function eventLine(ev: CalendarEvent, today: string): string {
  let when = shortDate(ev.start) + (ev.startTime ? ` ${ev.startTime}` : '');
  if (ev.end && ev.end !== ev.start) when += ` ~ ${shortDate(ev.end)}${ev.endTime ? ` ${ev.endTime}` : ''}`;
  else if (ev.endTime) when += `~${ev.endTime}`;
  const title = `<${ev.url}|${esc(ev.title).replace(/\|/g, '¦')}>`;
  const tags = ev.tags.map((t) => ` \`${esc(t)}\``).join('');
  return `• *${when}* ${title}${tags} · ${dDay(today, ev.start)}`;
}

export function eventList(events: CalendarEvent[], today: string): string {
  return events.map((e) => eventLine(e, today)).join('\n');
}
