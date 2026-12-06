/**
 * Notion 일정 DB 읽기. SDK 없이 fetch로 부른다 (deploy.ts의 GitHub 조회와 같은 방식).
 *
 * Notion API 2025-09-03부터 DB 하나가 여러 data source를 가질 수 있어서,
 * DB ID → data source ID를 한 번 찾은 뒤 그 data source를 조회한다.
 * integration을 DB에 연결(··· → Connections)하지 않으면 404가 난다.
 */

const API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2025-09-03';
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export interface CalendarEvent {
  id: string;
  title: string;
  url: string;
  /** KST 기준 시작 날짜 YYYY-MM-DD */
  start: string;
  /** 시간이 있는 일정이면 KST HH:MM */
  startTime?: string;
  end?: string;
  endTime?: string;
  tags: string[];
}

export interface CalendarSource {
  /** from~to(YYYY-MM-DD, 둘 다 포함)에 시작하는 일정, 날짜순 */
  events(from: string, to: string): Promise<CalendarEvent[]>;
}

export class NotionError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Notion 날짜 값(날짜만 또는 ISO 시각)을 KST 날짜·시각으로 바꾼다. */
export function toKst(value: string): { date: string; time?: string } {
  if (!value.includes('T')) return { date: value.slice(0, 10) };
  const d = new Date(new Date(value).getTime() + KST_OFFSET_MS).toISOString();
  return { date: d.slice(0, 10), time: d.slice(11, 16) };
}

interface NotionPage {
  id: string;
  url: string;
  properties: Record<string, NotionProperty>;
}

type NotionProperty =
  | { type: 'title'; title: { plain_text: string }[] }
  | { type: 'date'; date: { start: string; end: string | null } | null }
  | { type: 'multi_select'; multi_select: { name: string }[] }
  | { type: string; [k: string]: unknown };

/** 조회 결과 페이지 하나를 일정으로 바꾼다. 날짜가 비어 있으면 undefined. */
export function toEvent(page: NotionPage, dateProperty: string): CalendarEvent | undefined {
  const props = Object.values(page.properties);
  const date = page.properties[dateProperty];
  if (!date || date.type !== 'date' || !date.date) return undefined;
  const { start, end } = date.date as { start: string; end: string | null };

  const titleProp = props.find((p) => p.type === 'title') as { title: { plain_text: string }[] } | undefined;
  const title = titleProp?.title.map((t) => t.plain_text).join('').trim() || '(제목 없음)';
  const tags = props
    .filter((p) => p.type === 'multi_select')
    .flatMap((p) => (p as { multi_select: { name: string }[] }).multi_select.map((o) => o.name));

  const s = toKst(start);
  const e = end ? toKst(end) : undefined;
  return {
    id: page.id,
    title,
    url: page.url,
    start: s.date,
    startTime: s.time,
    end: e?.date,
    endTime: e?.time,
    tags,
  };
}

export function notionCalendar(opts: {
  token: string;
  databaseId: string;
  dateProperty: string;
  fetchImpl?: typeof fetch;
}): CalendarSource {
  const doFetch = opts.fetchImpl ?? fetch;
  let dataSourceId: string | undefined;

  const call = async <T>(method: 'GET' | 'POST', p: string, body?: unknown): Promise<T> => {
    const r = await doFetch(`${API}${p}`, {
      method,
      headers: {
        Authorization: `Bearer ${opts.token}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      const hint =
        r.status === 401
          ? 'NOTION_TOKEN이 틀렸어요'
          : r.status === 404
            ? '일정 DB를 찾을 수 없어요. DB의 ··· → Connections에 integration을 추가했는지 확인해 주세요'
            : `Notion API ${r.status}`;
      throw new NotionError(r.status, hint);
    }
    return (await r.json()) as T;
  };

  return {
    async events(from, to) {
      if (!dataSourceId) {
        const db = await call<{ data_sources?: { id: string }[] }>('GET', `/databases/${opts.databaseId}`);
        dataSourceId = db.data_sources?.[0]?.id;
        if (!dataSourceId) throw new NotionError(404, '일정 DB에 data source가 없어요');
      }
      const out: CalendarEvent[] = [];
      let cursor: string | undefined;
      do {
        const r = await call<{ results: NotionPage[]; has_more: boolean; next_cursor: string | null }>(
          'POST',
          `/data_sources/${dataSourceId}/query`,
          {
            filter: {
              and: [
                { property: opts.dateProperty, date: { on_or_after: from } },
                { property: opts.dateProperty, date: { on_or_before: to } },
              ],
            },
            sorts: [{ property: opts.dateProperty, direction: 'ascending' }],
            page_size: 100,
            ...(cursor ? { start_cursor: cursor } : {}),
          },
        );
        for (const page of r.results) {
          const ev = toEvent(page, opts.dateProperty);
          // 시각이 있는 일정은 UTC/KST 경계에서 하루 어긋날 수 있어 KST 날짜로 한 번 더 거른다.
          if (ev && ev.start >= from && ev.start <= to) out.push(ev);
        }
        cursor = r.has_more ? (r.next_cursor ?? undefined) : undefined;
      } while (cursor);
      return out.sort((a, b) => (a.start + (a.startTime ?? '')).localeCompare(b.start + (b.startTime ?? '')));
    },
  };
}
