import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { App } from '@slack/bolt';
import { addDays, eventList, kstHour, kstToday, shortDate, weekday } from '../calendar/format';
import { type CalendarEvent, type CalendarSource, notionCalendar } from '../calendar/notion';
import type { Config } from '../config';
import { slackChannelLookup } from '../relay/poster';
import { resolveChannel } from '../relay/router';

/**
 * 먼잘단 노션 `일정` DB를 Slack에서 본다.
 *
 *   /calendar          앞으로 30일 일정 (본인에게만)
 *   /calendar week     이번 주 (월~일)
 *   /calendar month    이번 달
 *
 * CALENDAR_CHANNEL을 정하면 자동 공지도 한다 (KST, CALENDAR_NOTIFY_HOUR시).
 *   - 월요일: 이번 주 일정 모아 보기
 *   - 화~일: 내일 일정이 있으면 D-1 알림
 * 같은 공지를 두 번 올리지 않도록 보낸 기록을 MEONJALDAN_HOME/.calendar/sent.json에 남긴다.
 * 릴리스 폴더 밖이라 /deploy로 재시작해도 기록이 이어진다.
 * 정한 시각에 봇이 꺼져 있었다면 그날 안에 켜졌을 때 보낸다.
 */

const PERSONA = { username: '먼잘단 일정', icon_emoji: ':calendar:' };
const LIST_LIMIT = 20;
const CHECK_EVERY_MS = 60_000;

export type CalendarRange = 'upcoming' | 'week' | 'month' | 'help';

export function parseRange(text: string | undefined): CalendarRange {
  const t = (text ?? '').trim().toLowerCase();
  if (t === '') return 'upcoming';
  if (['week', '이번주', '이번 주', '주'].includes(t)) return 'week';
  if (['month', '이번달', '이번 달', '달'].includes(t)) return 'month';
  return 'help';
}

/** 범위별 조회 기간 (YYYY-MM-DD, 둘 다 포함) */
export function rangeDates(range: Exclude<CalendarRange, 'help'>, today: string): { from: string; to: string; label: string } {
  if (range === 'week') {
    const monday = addDays(today, -((weekday(today) + 6) % 7));
    return { from: monday, to: addDays(monday, 6), label: '이번 주' };
  }
  if (range === 'month') {
    const first = `${today.slice(0, 7)}-01`;
    const nextFirst = addDays(first, 32).slice(0, 7) + '-01';
    return { from: first, to: addDays(nextFirst, -1), label: `${+today.slice(5, 7)}월` };
  }
  return { from: today, to: addDays(today, 30), label: '앞으로 30일' };
}

export function listMessage(label: string, from: string, to: string, events: CalendarEvent[], today: string, notionUrl?: string): string {
  const head = `:calendar: *${label} 일정* (${shortDate(from)} ~ ${shortDate(to)})`;
  const more = notionUrl ? `\n<${notionUrl}|노션에서 전체 보기>` : '';
  if (events.length === 0) return `${head}\n등록된 일정이 없어요.${more}`;
  const shown = events.slice(0, LIST_LIMIT);
  const rest = events.length - shown.length;
  return `${head}\n${eventList(shown, today)}${rest > 0 ? `\n…외 ${rest}개` : ''}${more}`;
}

// ------------------------------------------------------------------ 자동 공지

export interface NoticeJob {
  key: string;
  kind: 'weekly' | 'remind';
  from: string;
  to: string;
}

/** 지금 보내야 할 공지. 정한 시각 전이거나 오늘 이미 보냈으면 undefined. */
export function dueNotice(now: Date, notifyHour: number, sent: ReadonlySet<string>): NoticeJob | undefined {
  if (kstHour(now) < notifyHour) return undefined;
  const today = kstToday(now);
  // 월요일 주간 공지에 화요일 일정이 들어 있으니, 월요일엔 D-1 알림을 따로 보내지 않는다.
  const job: NoticeJob =
    weekday(today) === 1
      ? { key: `weekly:${today}`, kind: 'weekly', from: today, to: addDays(today, 6) }
      : { key: `remind:${today}`, kind: 'remind', from: addDays(today, 1), to: addDays(today, 1) };
  return sent.has(job.key) ? undefined : job;
}

export function noticeMessage(job: NoticeJob, events: CalendarEvent[], today: string): string | undefined {
  if (events.length === 0) return undefined; // 일정이 없으면 조용히 넘어간다
  if (job.kind === 'weekly') {
    return `:calendar: *이번 주 먼잘단 일정* (${shortDate(job.from)} ~ ${shortDate(job.to)})\n${eventList(events, today)}`;
  }
  return `:bell: *내일 일정이 있어요* (${shortDate(job.from)})\n${eventList(events, today)}`;
}

export interface SentStore {
  load(): Promise<Set<string>>;
  add(key: string): Promise<void>;
}

export function fileSentStore(home: string, keep = 60): SentStore {
  const file = path.join(home, '.calendar', 'sent.json');
  const read = async (): Promise<string[]> => {
    try {
      const v = JSON.parse(await fs.readFile(file, 'utf8')) as { sent?: unknown };
      return Array.isArray(v.sent) ? v.sent.filter((s): s is string => typeof s === 'string') : [];
    } catch {
      return [];
    }
  };
  return {
    async load() {
      return new Set(await read());
    },
    async add(key) {
      const list = [...(await read()).filter((k) => k !== key), key].slice(-keep);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ sent: list }, null, 2));
      await fs.rename(tmp, file);
    },
  };
}

// ------------------------------------------------------------------ 등록

export interface CalendarDeps {
  source?: CalendarSource;
  store?: SentStore;
  now?: () => Date;
  /** false면 자동 공지 타이머를 켜지 않는다 (테스트용) */
  schedule?: boolean;
}

const HELP = [
  '*먼잘단 일정* (노션 `일정` DB)',
  '`/calendar` 앞으로 30일',
  '`/calendar week` 이번 주',
  '`/calendar month` 이번 달',
].join('\n');

export function registerCalendar(app: App, config: Config, deps: CalendarDeps = {}): void {
  const cal = config.calendar;
  const source =
    deps.source ??
    (cal
      ? notionCalendar({ token: cal.notionToken, databaseId: cal.databaseId, dateProperty: cal.dateProperty })
      : undefined);
  const now = deps.now ?? (() => new Date());
  const notionUrl = cal ? `https://www.notion.so/${cal.databaseId.replace(/-/g, '')}` : undefined;

  app.command('/calendar', async ({ command, ack, respond }) => {
    await ack();
    const range = parseRange(command.text);
    if (range === 'help') {
      await respond({ response_type: 'ephemeral', text: HELP });
      return;
    }
    if (!source) {
      await respond({ response_type: 'ephemeral', text: '아직 노션 일정 연결이 설정되지 않았어요 (NOTION_TOKEN, NOTION_CALENDAR_ID).' });
      return;
    }
    const today = kstToday(now());
    const { from, to, label } = rangeDates(range, today);
    try {
      const events = await source.events(from, to);
      await respond({ response_type: 'ephemeral', text: listMessage(label, from, to, events, today, notionUrl) });
    } catch (err) {
      app.logger.error(`calendar: 조회 실패 ${(err as Error).message}`);
      await respond({ response_type: 'ephemeral', text: `일정을 가져오지 못했어요: ${(err as Error).message}` });
    }
  });

  if (!source || !cal?.channel || deps.schedule === false) {
    if (source && !cal?.channel) app.logger.info('calendar: CALENDAR_CHANNEL이 없어 자동 공지는 끕니다');
    return;
  }

  const store = deps.store ?? fileSentStore(config.appHome);
  const lookup = slackChannelLookup(app.client);
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const at = now();
      const job = dueNotice(at, cal.notifyHour, await store.load());
      if (!job) return;
      const events = await source.events(job.from, job.to);
      const text = noticeMessage(job, events, kstToday(at));
      if (text) {
        const channel = await resolveChannel(cal.channel!, config.channels, lookup);
        if (!channel) throw new Error(`채널을 찾을 수 없어요: ${cal.channel}`);
        await app.client.chat.postMessage({ channel, text, unfurl_links: false, unfurl_media: false, ...PERSONA });
        app.logger.info(`calendar: ${job.key} 공지 (${events.length}개)`);
      }
      // 일정이 없어 안 보낸 날도 기록해야 1분마다 다시 조회하지 않는다.
      await store.add(job.key);
    } catch (err) {
      // 기록을 남기지 않았으니 다음 확인 때 다시 시도한다.
      app.logger.error(`calendar: 자동 공지 실패 ${(err as Error).message}`);
    } finally {
      running = false;
    }
  };

  setInterval(() => void tick(), CHECK_EVERY_MS).unref();
  setTimeout(() => void tick(), 5_000).unref();
  app.logger.info(`calendar: 자동 공지 켜짐 (#${cal.channel.replace(/^#/, '')}, 매일 ${cal.notifyHour}시 KST)`);
}
