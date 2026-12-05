import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { parseApiKeys, parseChannels } from '../src/config';
import { type Poster, SlackPostError } from '../src/relay/poster';
import { relayRouter } from '../src/relay/router';

const KEY = 'a'.repeat(64);
const OTHER_KEY = 'b'.repeat(64);

function setup(poster?: Partial<Poster>, rateLimitPerMin = 60) {
  let n = 0;
  const p: Poster = {
    post: vi.fn(async () => ({ ts: `1700000000.00000${++n}` })),
    permalink: vi.fn(async () => 'https://example.slack.com/archives/C0123456/p1'),
    ...poster,
  };
  const app = express();
  app.use(
    '/api/v1',
    relayRouter({
      apiKeys: [KEY, OTHER_KEY],
      channels: parseChannels('reference=C0123456,general=C0999999'),
      lookup: async (name) => (name === 'random' ? 'C0RANDOM1' : undefined),
      rateLimitPerMin,
      poster: p,
    }),
  );
  return { app, poster: p };
}

describe('POST /api/v1/messages', () => {
  it('키가 없으면 401', async () => {
    const { app } = setup();
    const r = await request(app).post('/api/v1/messages').send({ channel: 'reference', text: 'hi' });
    expect(r.status).toBe(401);
  });

  it('틀린 키면 401', async () => {
    const { app } = setup();
    const r = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${'c'.repeat(64)}`)
      .send({ channel: 'reference', text: 'hi' });
    expect(r.status).toBe(401);
  });

  it('별칭이 없어도 채널 이름이나 ID로 어느 공개 채널에든 올린다', async () => {
    const { app, poster } = setup();
    const byName = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${KEY}`)
      .send({ channel: '#random', text: 'hi' });
    expect(byName.status).toBe(200);
    expect(poster.post).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'C0RANDOM1' }));
    const byId = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${KEY}`)
      .send({ channel: 'C0ANYTHING', text: 'hi' });
    expect(byId.status).toBe(200);
    expect(poster.post).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'C0ANYTHING' }));
  });

  it('찾을 수 없는 채널 이름이면 404', async () => {
    const { app, poster } = setup();
    const r = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${KEY}`)
      .send({ channel: 'nope', text: 'hi' });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('channel_not_found');
    expect(poster.post).not.toHaveBeenCalled();
  });

  it('형식이 틀리면 400', async () => {
    const { app } = setup();
    const r = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${KEY}`)
      .send({ channel: 'reference', text: '', extra: 1 });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_payload');
  });

  it('별칭으로 보내면 채널 ID로 바꿔 올리고 링크를 돌려준다', async () => {
    const { app, poster } = setup();
    const r = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${OTHER_KEY}`)
      .send({ channel: '#Reference', text: '*트렌드*', persona: { username: '아이디어 뱅크', icon_emoji: ':bulb:' } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, channel: 'C0123456', permalink: expect.any(String) });
    expect(poster.post).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C0123456', text: '*트렌드*', unfurl: false, persona: { username: '아이디어 뱅크', icon_emoji: ':bulb:' } }),
    );
  });

  it('replies는 본 메시지 스레드에 차례로 단다', async () => {
    const { app, poster } = setup();
    const r = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${KEY}`)
      .send({ channel: 'reference', text: 'main', replies: ['r1', 'r2'] });
    expect(r.status).toBe(200);
    expect(r.body.replies).toHaveLength(2);
    const calls = (poster.post as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(calls[1]).toMatchObject({ text: 'r1', thread_ts: r.body.ts });
    expect(calls[2]).toMatchObject({ text: 'r2', thread_ts: r.body.ts });
  });

  it('Slack 오류는 502와 오류 이름, 이미 올라간 위치를 돌려준다', async () => {
    let call = 0;
    const { app } = setup({
      post: vi.fn(async () => {
        call += 1;
        if (call === 2) throw new SlackPostError('not_in_channel');
        return { ts: '1700000000.000001' };
      }),
    });
    const r = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${KEY}`)
      .send({ channel: 'reference', text: 'main', replies: ['r1'] });
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ slack_error: 'not_in_channel', ts: '1700000000.000001', replies_posted: 0 });
  });

  it('1분 요청 수를 넘으면 429', async () => {
    const { app } = setup(undefined, 2);
    const send = () =>
      request(app).post('/api/v1/messages').set('Authorization', `Bearer ${KEY}`).send({ channel: 'reference', text: 'x' });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
  });
});

describe('설정 읽기', () => {
  it('채널 별칭 형식 오류를 잡고, 비어 있어도 된다', () => {
    expect(() => parseChannels('reference')).toThrow();
    expect(() => parseChannels('reference=abc')).toThrow();
    expect(parseChannels('').size).toBe(0);
  });
  it('짧은 키를 거절한다', () => {
    expect(() => parseApiKeys('short')).toThrow();
  });
});
