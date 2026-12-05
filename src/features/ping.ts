import type { App } from '@slack/bolt';

/**
 * 예시 기능: 봇을 멘션하면 살아 있다고 답한다.
 * manifest.json의 app_mention 이벤트와 Event Subscriptions Request URL을 켜야 동작한다.
 */
export function registerPing(app: App): void {
  app.event('app_mention', async ({ event, say }) => {
    if (/\bping\b|핑/i.test(event.text)) {
      await say({ text: 'pong 🏓 먼잘단 봇이 잘 돌아가고 있어요.', thread_ts: event.ts });
    }
  });
}
