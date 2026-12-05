import express, { type Router } from 'express';
import { z } from 'zod';
import { bearerAuth } from './auth';
import { rateLimit } from './rateLimit';
import { type Poster, SlackPostError } from './poster';

// Slack 메시지 text 최대 길이는 40,000자. 여유를 두고 자른다.
const MAX_TEXT = 39_000;

const PersonaSchema = z
  .object({
    username: z.string().min(1).max(80).optional(),
    icon_emoji: z
      .string()
      .regex(/^:[a-z0-9_+-]+:$/, 'icon_emoji는 :bulb: 형식이어야 합니다')
      .optional(),
    icon_url: z.url({ protocol: /^https$/ }).optional(),
  })
  .strict();

export const MessageSchema = z
  .object({
    // 별칭(예: "reference") 또는 허용 목록에 있는 채널 ID
    channel: z.string().min(1).max(80),
    text: z.string().min(1).max(MAX_TEXT),
    thread_ts: z
      .string()
      .regex(/^\d+\.\d+$/, 'thread_ts 형식이 올바르지 않습니다')
      .optional(),
    // 본 메시지를 올린 뒤 그 스레드에 차례로 달 답글
    replies: z.array(z.string().min(1).max(MAX_TEXT)).max(30).optional(),
    unfurl: z.boolean().default(false),
    // 보내는 이름·아이콘 바꾸기 (예: 아이디어 뱅크 / :bulb:). chat:write.customize 권한 필요
    persona: PersonaSchema.optional(),
  })
  .strict();

export type MessageRequest = z.infer<typeof MessageSchema>;

export interface RelayDeps {
  apiKeys: string[];
  channels: Map<string, string>;
  rateLimitPerMin: number;
  poster: Poster;
  log?: (msg: string) => void;
}

export function resolveChannel(input: string, channels: Map<string, string>): string | undefined {
  const alias = input.trim().replace(/^#/, '').toLowerCase();
  if (channels.has(alias)) return channels.get(alias);
  // 채널 ID를 직접 보낸 경우에도 허용 목록에 있어야 한다.
  for (const id of channels.values()) if (id === input.trim()) return id;
  return undefined;
}

export function relayRouter(deps: RelayDeps): Router {
  const log = deps.log ?? (() => {});
  const router = express.Router();

  router.use(express.json({ limit: '256kb' }));
  router.use(bearerAuth(deps.apiKeys));
  router.use(rateLimit(deps.rateLimitPerMin));

  // 사용할 수 있는 채널 별칭 목록 (호출하는 쪽이 확인용으로 쓴다)
  router.get('/channels', (_req, res) => {
    res.json({ ok: true, channels: [...deps.channels.keys()] });
  });

  router.post('/messages', async (req, res) => {
    const parsed = MessageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'invalid_payload',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
      return;
    }
    const body = parsed.data;
    const channel = resolveChannel(body.channel, deps.channels);
    if (!channel) {
      res.status(403).json({ ok: false, error: 'channel_not_allowed' });
      return;
    }

    let mainTs: string | undefined;
    const replies: { ts: string }[] = [];
    try {
      const main = await deps.poster.post({
        channel,
        text: body.text,
        thread_ts: body.thread_ts,
        unfurl: body.unfurl,
        persona: body.persona,
      });
      mainTs = main.ts;
      const threadTs = body.thread_ts ?? main.ts;
      for (const text of body.replies ?? []) {
        const r = await deps.poster.post({
          channel,
          text,
          thread_ts: threadTs,
          unfurl: body.unfurl,
          persona: body.persona,
        });
        replies.push({ ts: r.ts });
      }
      const permalink = await deps.poster.permalink(channel, main.ts);
      log(
        `posted key#${res.locals.keyIndex} channel=${body.channel} ts=${main.ts} replies=${replies.length}`,
      );
      res.json({ ok: true, channel, ts: main.ts, permalink, replies });
    } catch (err) {
      if (err instanceof SlackPostError) {
        log(`slack_error key#${res.locals.keyIndex} channel=${body.channel} error=${err.slackError}`);
        // 본 메시지는 올라갔는데 답글 중간에 실패한 경우, 어디까지 올라갔는지 함께 알려 준다.
        res.status(502).json({
          ok: false,
          error: 'slack_error',
          slack_error: err.slackError,
          ...(mainTs ? { ts: mainTs, replies_posted: replies.length } : {}),
        });
        return;
      }
      log(`internal_error ${(err as Error).message}`);
      res.status(500).json({ ok: false, error: 'internal_error' });
    }
  });

  return router;
}
