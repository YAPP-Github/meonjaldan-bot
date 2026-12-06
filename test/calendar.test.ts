import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { addDays, dDay, eventLine, kstToday, shortDate, weekday } from '../src/calendar/format';
import { type CalendarEvent, notionCalendar, toEvent, toKst } from '../src/calendar/notion';
import { loadConfig, parseNotionId } from '../src/config';
import {
  dueNotice,
  fileSentStore,
  listMessage,
  noticeMessage,
  parseRange,
  rangeDates,
} from '../src/features/calendar';

const DB = '42d3f2d5455b8096a03ef51caf347d06';
// 2026-12-07(월) 09:30 KST = 00:30 UTC
const MON_0930 = new Date('2026-12-07T00:30:00Z');

const ev = (start: string, title = '정기회의 ①', extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: start,
  title,
  url: `https://www.notion.so/${start}`,
  start,
  tags: [],
  ...extra,
});

const page = (start: string | null, title = '기획리뷰', end: string | null = null) => ({
  id: 'p1',
  url: 'https://www.notion.so/p1',
  properties: {
    Name: { type: 'title', title: [{ plain_text: title }] },
    Date: { type: 'date', date: start ? { start, end } : null },
    Tags: { type: 'multi_select', multi_select: [{ name: '전체' }] },
  },
});

describe('날짜 도우미 (KST)', () => {
  it('UTC 15시 이후는 KST 다음 날이다', () => {
    expect(kstToday(new Date('2026-12-06T14:59:00Z'))).toBe('2026-12-06');
    expect(kstToday(new Date('2026-12-06T15:00:00Z'))).toBe('2026-12-07');
  });
  it('요일·더하기·D-day', () => {
    expect(weekday('2026-12-07')).toBe(1);
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(shortDate('2026-12-08')).toBe('12/8 (화)');
    expect(dDay('2026-12-06', '2026-12-08')).toBe('D-2');
    expect(dDay('2026-12-08', '2026-12-08')).toBe('D-Day');
  });
  it('노션 시각 값은 KST로 바꾼다', () => {
    expect(toKst('2026-12-08')).toEqual({ date: '2026-12-08' });
    expect(toKst('2026-12-08T19:00:00.000+09:00')).toEqual({ date: '2026-12-08', time: '19:00' });
    expect(toKst('2026-12-08T16:00:00.000Z')).toEqual({ date: '2026-12-09', time: '01:00' });
  });
});

describe('toEvent', () => {
  it('제목·날짜·태그를 읽고, 날짜가 없으면 건너뛴다', () => {
    expect(toEvent(page('2026-12-12') as never, 'Date')).toMatchObject({
      title: '기획리뷰',
      start: '2026-12-12',
      tags: ['전체'],
    });
    expect(toEvent(page(null) as never, 'Date')).toBeUndefined();
    expect(toEvent(page('2026-12-12') as never, '날짜')).toBeUndefined();
  });
  it('기간 일정은 끝 날짜도 읽는다', () => {
    expect(toEvent(page('2026-12-19', '얍커톤', '2026-12-20') as never, 'Date')).toMatchObject({
      start: '2026-12-19',
      end: '2026-12-20',
    });
  });
});

describe('메시지 형식', () => {
  it('한 줄에 날짜·링크·D-day, 제목은 이스케이프', () => {
    const line = eventLine(ev('2026-12-08', 'A<B> | C', { startTime: '19:00', tags: ['회의'] }), '2026-12-06');
    expect(line).toBe('• *12/8 (화) 19:00* <https://www.notion.so/2026-12-08|A&lt;B&gt; ¦ C> `회의` · D-2');
  });
  it('기간 일정은 ~로 잇는다', () => {
    expect(eventLine(ev('2026-12-19', '얍커톤', { end: '2026-12-20' }), '2026-12-19')).toContain(
      '12/19 (토) ~ 12/20 (일)',
    );
  });
  it('일정이 없으면 없다고 말한다', () => {
    expect(listMessage('이번 주', '2026-12-07', '2026-12-13', [], '2026-12-07')).toContain('등록된 일정이 없어요');
  });
});

describe('/calendar 범위', () => {
  it('인자를 읽는다', () => {
    expect(parseRange('')).toBe('upcoming');
    expect(parseRange('Week')).toBe('week');
    expect(parseRange('이번달')).toBe('month');
    expect(parseRange('뭐야')).toBe('help');
  });
  it('이번 주는 월~일, 이번 달은 1일~말일', () => {
    expect(rangeDates('week', '2026-12-13')).toMatchObject({ from: '2026-12-07', to: '2026-12-13' });
    expect(rangeDates('week', '2026-12-07')).toMatchObject({ from: '2026-12-07', to: '2026-12-13' });
    expect(rangeDates('month', '2027-02-10')).toMatchObject({ from: '2027-02-01', to: '2027-02-28' });
    expect(rangeDates('upcoming', '2026-12-06')).toMatchObject({ from: '2026-12-06', to: '2027-01-05' });
  });
});

describe('자동 공지 일정', () => {
  it('정한 시각 전에는 보내지 않는다', () => {
    expect(dueNotice(new Date('2026-12-06T23:59:00Z'), 9, new Set())).toBeUndefined(); // 월 08:59 KST
  });
  it('월요일은 이번 주(월~일) 공지', () => {
    expect(dueNotice(MON_0930, 9, new Set())).toEqual({
      key: 'weekly:2026-12-07',
      kind: 'weekly',
      from: '2026-12-07',
      to: '2026-12-13',
    });
  });
  it('다른 날은 내일 일정 D-1 알림', () => {
    expect(dueNotice(new Date('2026-12-11T03:00:00Z'), 9, new Set())).toEqual({
      key: 'remind:2026-12-11',
      kind: 'remind',
      from: '2026-12-12',
      to: '2026-12-12',
    });
  });
  it('오늘 이미 보냈으면 다시 보내지 않는다 (밤늦게 재시작해도)', () => {
    expect(dueNotice(new Date('2026-12-07T14:00:00Z'), 9, new Set(['weekly:2026-12-07']))).toBeUndefined();
  });
  it('일정이 없으면 메시지를 만들지 않는다', () => {
    const job = dueNotice(MON_0930, 9, new Set())!;
    expect(noticeMessage(job, [], '2026-12-07')).toBeUndefined();
    expect(noticeMessage(job, [ev('2026-12-08')], '2026-12-07')).toContain('이번 주 먼잘단 일정');
  });
});

describe('fileSentStore', () => {
  it('보낸 기록을 파일에 남기고 오래된 것은 버린다', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'cal-'));
    const store = fileSentStore(home, 2);
    expect((await store.load()).size).toBe(0);
    await store.add('a');
    await store.add('b');
    await store.add('c');
    expect([...(await fileSentStore(home).load())]).toEqual(['b', 'c']);
  });
});

describe('notionCalendar', () => {
  it('DB → data source를 찾고, 날짜 필터로 조회하고, 다음 페이지까지 읽는다', async () => {
    const calls: { url: string; body?: unknown }[] = [];
    const responses = [
      { data_sources: [{ id: 'ds1' }] },
      { results: [page('2026-12-12', '기획리뷰')], has_more: true, next_cursor: 'c2' },
      { results: [page('2026-12-08', '정기회의 ①')], has_more: false, next_cursor: null },
    ];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body ? JSON.parse(init.body as string) : undefined });
      return new Response(JSON.stringify(responses.shift()), { status: 200 });
    }) as unknown as typeof fetch;

    const cal = notionCalendar({ token: 'secret', databaseId: DB, dateProperty: 'Date', fetchImpl });
    const events = await cal.events('2026-12-06', '2026-12-31');
    expect(events.map((e) => e.title)).toEqual(['정기회의 ①', '기획리뷰']);
    expect(calls[0].url).toBe(`https://api.notion.com/v1/databases/${DB}`);
    expect(calls[1].url).toBe('https://api.notion.com/v1/data_sources/ds1/query');
    expect(JSON.stringify(calls[1].body)).toContain('"on_or_after":"2026-12-06"');
    expect(calls[2].body).toMatchObject({ start_cursor: 'c2' });
  });

  it('404면 Connections 연결을 안내한다', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
    const cal = notionCalendar({ token: 'x', databaseId: DB, dateProperty: 'Date', fetchImpl });
    await expect(cal.events('2026-12-06', '2026-12-31')).rejects.toThrow('Connections');
  });
});

describe('config', () => {
  const base = {
    SLACK_BOT_TOKEN: 'xoxb-1',
    SLACK_SIGNING_SECRET: 's',
    RELAY_API_KEYS: 'k'.repeat(32),
  };
  it('노션 값이 없으면 일정 기능은 꺼진다', () => {
    expect(loadConfig(base).calendar).toBeUndefined();
  });
  it('노션 링크에서 DB ID를 뽑고 기본값을 채운다', () => {
    const c = loadConfig({
      ...base,
      NOTION_TOKEN: 'ntn_x',
      NOTION_CALENDAR_ID: `https://app.notion.com/p/kkardd/${DB}?v=42d3f2d5455b80cfb21e000c6770ef95`,
      CALENDAR_CHANNEL: 'general',
    }).calendar;
    expect(c).toEqual({ notionToken: 'ntn_x', databaseId: DB, dateProperty: 'Date', channel: 'general', notifyHour: 9 });
  });
  it('하이픈 있는 ID도 받는다', () => {
    expect(parseNotionId('42d3f2d5-455b-8096-a03e-f51caf347d06')).toBe(DB);
  });
});
