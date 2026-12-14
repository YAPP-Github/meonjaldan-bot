import type { App } from '@slack/bolt';
import { describe, expect, it } from 'vitest';
import { type Config, loadConfig, type OtpAccount, parseOtpAccounts, parseUserIds } from '../src/config';
import {
  auditMessage,
  canUseOtp,
  codeMessage,
  DENIED,
  NOT_CONFIGURED,
  registerOtp,
  selectAccount,
  type SlackUser,
} from '../src/features/otp';
import { base32Decode, hotp, normalizeBase32, totp, totpNow } from '../src/otp/totp';

// RFC 6238 부록 B의 시드 (공개 테스트 값)
const SEED_SHA1 = Buffer.from('12345678901234567890');
const SEED_SHA256 = Buffer.from('12345678901234567890123456789012');
const SEED_SHA512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234');
// SEED_SHA1을 base32로 쓴 값
const SEED_SHA1_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('RFC 6238 부록 B 테스트 벡터 (8자리)', () => {
  const vectors: [number, string, string, string][] = [
    // [Unix 초, SHA1, SHA256, SHA512]
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  it.each(vectors)('T=%i', (t, sha1, sha256, sha512) => {
    expect(totp(SEED_SHA1, t * 1000, { digits: 8 })).toBe(sha1);
    expect(totp(SEED_SHA256, t * 1000, { digits: 8, algorithm: 'sha256' })).toBe(sha256);
    expect(totp(SEED_SHA512, t * 1000, { digits: 8, algorithm: 'sha512' })).toBe(sha512);
  });

  it('기본값은 SHA1·30초·6자리 (8자리 값의 뒤 6자리)', () => {
    expect(totp(SEED_SHA1, 59_000)).toBe('287082');
    expect(totp(SEED_SHA1, 1111111109_000)).toBe('081804');
  });
});

describe('RFC 4226 부록 D HOTP', () => {
  it('카운터 0~9', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expect(expected.map((_, i) => hotp(SEED_SHA1, i))).toEqual(expected);
  });
});

describe('base32', () => {
  it('RFC 4648 테스트 벡터', () => {
    const cases: [string, string][] = [
      ['', ''],
      ['MY======', 'f'],
      ['MZXQ====', 'fo'],
      ['MZXW6===', 'foo'],
      ['MZXW6YQ=', 'foob'],
      ['MZXW6YTB', 'fooba'],
      ['MZXW6YTBOI======', 'foobar'],
    ];
    for (const [b32, plain] of cases) expect(base32Decode(b32).toString()).toBe(plain);
  });

  it('Google이 보여 주는 소문자·4자리 띄어쓰기 형식도 받는다', () => {
    const spaced = SEED_SHA1_B32.toLowerCase().replace(/(.{4})/g, '$1 ').trim();
    expect(normalizeBase32(spaced)).toBe(SEED_SHA1_B32);
    expect(base32Decode(spaced).equals(SEED_SHA1)).toBe(true);
    expect(base32Decode(`${SEED_SHA1_B32}\n`).equals(SEED_SHA1)).toBe(true);
  });

  it('base32가 아닌 문자는 거절하고, 오류에 입력값을 담지 않는다', () => {
    expect(() => base32Decode('ABC1')).toThrow(/base32/);
    try {
      base32Decode('SECRET01');
    } catch (err) {
      expect((err as Error).message).not.toContain('SECRET');
    }
  });
});

describe('totpNow', () => {
  const key = base32Decode(SEED_SHA1_B32);
  it('남은 시간과 다음 코드', () => {
    // 1111111109초 = 30초 구간의 29초째 → 1초 남음
    const n = totpNow(key, 1111111109_000);
    expect(n).toEqual({ code: '081804', remaining: 1, next: '050471' });
    expect(totpNow(key, 1111111110_000).code).toBe('050471');
    expect(totpNow(key, 1111111110_000).remaining).toBe(30);
    expect(totpNow(key, 1111111110_999).remaining).toBe(30);
  });
});

describe('OTP_ACCOUNTS 설정', () => {
  const SECRET = 'jbsw y3dp ehpk 3pxp jbsw y3dp ehpk 3pxp';

  it('여러 계정을 읽고, 비밀키의 공백·소문자를 허용한다', () => {
    const list = parseOtpAccounts(JSON.stringify({ team: SECRET, design: SEED_SHA1_B32 }));
    expect(list.map((a) => a.name)).toEqual(['team', 'design']);
    expect(list[0].key.equals(base32Decode('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'))).toBe(true);
    expect(list[1].key.equals(SEED_SHA1)).toBe(true);
  });

  it('비어 있으면 계정이 없다', () => {
    expect(parseOtpAccounts(undefined)).toEqual([]);
    expect(parseOtpAccounts('  ')).toEqual([]);
    expect(parseOtpAccounts('{}')).toEqual([]);
  });

  it('잘못된 값은 거절하되, 오류 메시지에 비밀키를 담지 않는다', () => {
    const bad: string[] = [
      `{"team": "${SEED_SHA1_B32}"`, // JSON 깨짐
      `["${SEED_SHA1_B32}"]`,
      `{"team": "${SEED_SHA1_B32}01"}`, // base32 아님
      '{"team": "GEZDGNBV"}', // 너무 짧음
      '{"team": 123}',
      `{"a b": "${SEED_SHA1_B32}"}`,
      `{"Team": "${SEED_SHA1_B32}", "team": "${SEED_SHA1_B32}"}`,
    ];
    for (const raw of bad) {
      let message = '';
      try {
        parseOtpAccounts(raw);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, raw).toMatch(/OTP_ACCOUNTS/);
      expect(message, raw).not.toContain('GEZDGNBV');
    }
  });

  it('OTP_ALLOWED_USERS는 Slack 사용자 ID 목록', () => {
    expect(parseUserIds(' U012ABC, W0XYZ12 ,', 'OTP_ALLOWED_USERS')).toEqual(['U012ABC', 'W0XYZ12']);
    expect(parseUserIds('', 'OTP_ALLOWED_USERS')).toEqual([]);
    expect(() => parseUserIds('kkardy', 'OTP_ALLOWED_USERS')).toThrow(/OTP_ALLOWED_USERS/);
  });

  it('loadConfig: OTP_ACCOUNTS가 없으면 otp는 꺼진다', () => {
    const base = { SLACK_BOT_TOKEN: 'xoxb-1', SLACK_SIGNING_SECRET: 's', RELAY_API_KEYS: 'k'.repeat(64) };
    expect(loadConfig(base).otp).toBeUndefined();
    const c = loadConfig({
      ...base,
      OTP_ACCOUNTS: `{"team": "${SEED_SHA1_B32}"}`,
      OTP_ALLOWED_USERS: 'U012ABC',
      OTP_LOG_CHANNEL: ' #otp-log ',
    });
    expect(c.otp?.accounts.map((a) => a.name)).toEqual(['team']);
    expect(c.otp?.allowedUsers).toEqual(['U012ABC']);
    expect(c.otp?.logChannel).toBe('#otp-log');
  });
});

const acct = (name: string): OtpAccount => ({ name, key: SEED_SHA1 });

describe('계정 고르기', () => {
  const one = [acct('team')];
  const many = [acct('team'), acct('design')];
  it('/otp: 계정이 하나면 그 계정, 여럿이면 목록', () => {
    expect(selectAccount(one, '')).toEqual({ kind: 'code', account: one[0] });
    expect(selectAccount(one, '  ')).toEqual({ kind: 'code', account: one[0] });
    expect(selectAccount(many, '')).toEqual({ kind: 'list' });
  });
  it('/otp <이름>: 대소문자 무시', () => {
    expect(selectAccount(many, ' Design ')).toEqual({ kind: 'code', account: many[1] });
    expect(selectAccount(one, 'team')).toEqual({ kind: 'code', account: one[0] });
  });
  it('없는 이름', () => {
    expect(selectAccount(many, 'ops')).toEqual({ kind: 'unknown', name: 'ops' });
    expect(selectAccount(one, 'ops')).toEqual({ kind: 'unknown', name: 'ops' });
  });
});

describe('권한', () => {
  const T = 'T0TEAM';
  const member: SlackUser = { team_id: T };
  const base = { userId: 'U1', allowedUsers: [] as string[], commandTeamId: T, workspaceTeamId: T };

  it('OTP_ALLOWED_USERS가 있으면 목록에 있는 사람만', () => {
    expect(canUseOtp({ userId: 'U1', allowedUsers: ['U1', 'U2'] })).toBe(true);
    expect(canUseOtp({ userId: 'U3', allowedUsers: ['U1', 'U2'] })).toBe(false);
  });
  it('비어 있으면 워크스페이스 멤버 누구나', () => {
    expect(canUseOtp({ ...base, user: member })).toBe(true);
  });
  it('봇·게스트·탈퇴·다른 조직·정보 없음은 거절', () => {
    for (const extra of [
      { is_bot: true },
      { is_app_user: true },
      { is_restricted: true },
      { is_ultra_restricted: true },
      { deleted: true },
      { is_stranger: true },
      { team_id: 'T0OTHER' },
    ]) {
      expect(canUseOtp({ ...base, user: { ...member, ...extra } }), JSON.stringify(extra)).toBe(false);
    }
    expect(canUseOtp({ ...base, user: undefined })).toBe(false);
    expect(canUseOtp({ ...base, commandTeamId: 'T0OTHER', user: member })).toBe(false);
    expect(canUseOtp({ ...base, workspaceTeamId: undefined, user: member })).toBe(false);
  });
});

describe('메시지', () => {
  it('남은 시간이 5초보다 많으면 지금 코드만', () => {
    const t = codeMessage('team', { code: '123456', remaining: 6, next: '654321' });
    expect(t).toContain('`123456`');
    expect(t).toContain('6초 남음');
    expect(t).not.toContain('654321');
  });
  it('5초 이하면 다음 코드도', () => {
    const t = codeMessage('team', { code: '123456', remaining: 5, next: '654321' });
    expect(t).toContain('`654321`');
  });
  it('감사 기록에는 사람·계정·시각만', () => {
    const t = auditMessage('U1', 'team', new Date('2026-12-14T00:00:00Z'));
    expect(t).toContain('<@U1>');
    expect(t).toContain('*team*');
    expect(t).not.toMatch(/`\d{6}`/);
  });
});

// ------------------------------------------------------------------ /otp 명령 (가짜 Slack 앱)

type Handler = (args: Record<string, unknown>) => Promise<void>;

function fakeApp(opts: { user?: SlackUser; postOk?: boolean } = {}) {
  let handler: Handler | undefined;
  const logs: string[] = [];
  const posts: Record<string, unknown>[] = [];
  const log = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  const app = {
    command: (_name: string, h: Handler) => {
      handler = h;
    },
    logger: { info: log, warn: log, error: log, debug: log },
    client: {
      auth: { test: async () => ({ team_id: 'T0TEAM' }) },
      users: { info: async () => ({ user: opts.user ?? { team_id: 'T0TEAM' } }) },
      chat: {
        postMessage: async (m: Record<string, unknown>) => {
          if (opts.postOk === false) throw new Error('channel_not_found');
          posts.push(m);
          return { ok: true, ts: '1.1' };
        },
      },
    },
  };
  const run = async (text: string, user = 'U1') => {
    const replies: { response_type?: string; text: string }[] = [];
    await handler!({
      command: { text, user_id: user, team_id: 'T0TEAM', channel_id: 'C1' },
      ack: async () => undefined,
      respond: async (r: { response_type?: string; text: string }) => void replies.push(r),
    });
    return replies;
  };
  return { app: app as unknown as App, run, logs, posts };
}

const config = (otp?: Config['otp']): Config =>
  ({ channels: new Map(), otp }) as unknown as Config;

// 1111111109초: 남은 시간 1초 → 다음 코드도 나온다
const NOW = new Date(1111111109_000);

describe('/otp 명령', () => {
  const accounts = [{ name: 'team', key: base32Decode(SEED_SHA1_B32) }];

  it('설정이 없으면 안내만', async () => {
    const f = fakeApp();
    registerOtp(f.app, config(undefined), { now: () => NOW });
    expect(await f.run('')).toEqual([{ response_type: 'ephemeral', text: NOT_CONFIGURED }]);
  });

  it('코드는 본인에게만 보이고, 로그·기록에는 코드가 없다', async () => {
    const f = fakeApp();
    registerOtp(f.app, config({ accounts, allowedUsers: [], logChannel: 'C0LOG1234' }), {
      now: () => NOW,
      lookup: async () => undefined,
    });
    const replies = await f.run('');
    expect(replies).toHaveLength(1);
    expect(replies[0].response_type).toBe('ephemeral');
    expect(replies[0].text).toContain('`081804`');
    expect(replies[0].text).toContain('`050471`');
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0].channel).toBe('C0LOG1234');
    const everything = [...f.logs, ...f.posts.map((p) => JSON.stringify(p))].join('\n');
    for (const secret of ['081804', '050471', SEED_SHA1_B32, '12345678901234567890']) {
      expect(everything).not.toContain(secret);
    }
  });

  it('허용되지 않은 사용자는 거절', async () => {
    const f = fakeApp();
    registerOtp(f.app, config({ accounts, allowedUsers: ['U2'] }), { now: () => NOW });
    expect(await f.run('', 'U1')).toEqual([{ response_type: 'ephemeral', text: DENIED }]);
    const guest = fakeApp({ user: { team_id: 'T0TEAM', is_restricted: true } });
    registerOtp(guest.app, config({ accounts, allowedUsers: [] }), { now: () => NOW });
    expect(await guest.run('')).toEqual([{ response_type: 'ephemeral', text: DENIED }]);
  });

  it('기록 채널에 못 쓰면 코드를 주지 않는다', async () => {
    const f = fakeApp({ postOk: false });
    registerOtp(f.app, config({ accounts, allowedUsers: [], logChannel: 'C0LOG1234' }), { now: () => NOW });
    const replies = await f.run('');
    expect(replies[0].response_type).toBe('ephemeral');
    expect(replies[0].text).toContain('기록을 남길 수 없어서');
    expect(replies[0].text).not.toContain('081804');
  });

  it('계정이 여럿이면 목록, 없는 이름이면 목록과 함께 안내', async () => {
    const f = fakeApp();
    const two = [...accounts, { name: 'design', key: SEED_SHA1 }];
    registerOtp(f.app, config({ accounts: two, allowedUsers: [] }), { now: () => NOW });
    const list = await f.run('');
    expect(list[0].text).toContain('/otp team');
    expect(list[0].text).toContain('/otp design');
    expect(list[0].text).not.toContain('081804');
    const unknown = await f.run('<ops>');
    expect(unknown[0].text).toContain('&lt;ops&gt;');
    expect((await f.run('DESIGN'))[0].text).toContain('*design*');
  });
});
