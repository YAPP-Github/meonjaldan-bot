import type { App } from '@slack/bolt';

type WebClient = App['client'];
type PostMessageArgs = Parameters<WebClient['chat']['postMessage']>[0];

export interface Persona {
  username?: string;
  icon_emoji?: string;
  icon_url?: string;
}

export interface PostInput {
  channel: string; // 실제 채널 ID
  text: string; // Slack mrkdwn
  thread_ts?: string;
  unfurl: boolean;
  persona?: Persona;
}

export interface PostResult {
  ts: string;
}

export interface Poster {
  post(input: PostInput): Promise<PostResult>;
  permalink(channel: string, ts: string): Promise<string | undefined>;
}

/** Slack이 돌려준 오류 이름(예: not_in_channel)을 그대로 담는다. */
export class SlackPostError extends Error {
  constructor(public readonly slackError: string) {
    super(`slack_error: ${slackError}`);
  }
}

export function slackPoster(client: WebClient): Poster {
  return {
    async post({ channel, text, thread_ts, unfurl, persona }) {
      try {
        const args: Record<string, unknown> = {
          channel,
          text,
          unfurl_links: unfurl,
          unfurl_media: unfurl,
        };
        if (thread_ts) args.thread_ts = thread_ts;
        if (persona?.username) args.username = persona.username;
        if (persona?.icon_url) args.icon_url = persona.icon_url;
        else if (persona?.icon_emoji) args.icon_emoji = persona.icon_emoji;
        // Slack SDK의 인자 타입이 경우의 수별 유니온이라, 위에서 만든 객체를 그대로 넘긴다.
        const r = await client.chat.postMessage(args as unknown as PostMessageArgs);
        if (!r.ok || !r.ts) throw new SlackPostError(r.error ?? 'unknown_error');
        return { ts: r.ts };
      } catch (err) {
        if (err instanceof SlackPostError) throw err;
        const code = (err as { data?: { error?: string } }).data?.error;
        throw new SlackPostError(code ?? 'request_failed');
      }
    },
    async permalink(channel, ts) {
      try {
        const r = await client.chat.getPermalink({ channel, message_ts: ts });
        return r.permalink;
      } catch {
        return undefined;
      }
    },
  };
}
