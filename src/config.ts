import { z } from 'zod';

/**
 * 환경 변수에서 설정을 읽는다. 비밀값은 저장소에 두지 않고 .env(또는 launchd 환경)로만 넣는다.
 */
const EnvSchema = z.object({
  SLACK_BOT_TOKEN: z.string().startsWith('xoxb-', 'SLACK_BOT_TOKEN은 xoxb-로 시작해야 합니다'),
  SLACK_SIGNING_SECRET: z.string().min(1, 'SLACK_SIGNING_SECRET이 비어 있습니다'),
  // 쉼표로 구분한 API 키 목록. 호출하는 곳마다 다른 키를 주면 하나만 바꾸기 쉽다.
  RELAY_API_KEYS: z.string().min(1, 'RELAY_API_KEYS가 비어 있습니다'),
  // 별칭=채널ID 목록. 여기 있는 채널에만 글을 올린다 (허용 목록).
  CHANNELS: z.string().min(1, 'CHANNELS가 비어 있습니다'),
  PORT: z.coerce.number().int().positive().default(4736),
  // 기본은 localhost에만 열어 둔다. 외부 접근은 Cloudflare Tunnel이 localhost로 연결해 준다.
  HOST: z.string().default('127.0.0.1'),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(60),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  // /deploy 기록을 남길 채널 ID. 비우면 Slack 배포 기능이 꺼진다.
  DEPLOY_CHANNEL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .regex(/^[CG][A-Z0-9]{6,}$/, 'DEPLOY_CHANNEL은 C로 시작하는 채널 ID여야 합니다')
      .optional(),
  ),
  // 맥 미니 설치 경로(.env, releases/, current 가 있는 곳). launchd가 넣어 준다.
  MEONJALDAN_HOME: z.string().optional(),
  // 배포할 코드가 있는 GitHub 저장소 (공개 저장소라 CI 조회에 토큰이 필요 없다)
  GITHUB_REPO: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/, 'GITHUB_REPO는 owner/repo 형식이어야 합니다')
    .default('YAPP-Github/meonjaldan-bot'),
});

export interface Config {
  slackBotToken: string;
  slackSigningSecret: string;
  apiKeys: string[];
  channels: Map<string, string>;
  port: number;
  host: string;
  rateLimitPerMin: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  deployChannel?: string;
  appHome: string;
  githubRepo: string;
}

const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;

export function parseChannels(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) {
      throw new Error(`CHANNELS 형식 오류: "${entry}" (별칭=채널ID 형식이어야 합니다)`);
    }
    const alias = entry.slice(0, eq).trim().replace(/^#/, '').toLowerCase();
    const id = entry.slice(eq + 1).trim();
    if (!CHANNEL_ID.test(id)) {
      throw new Error(`CHANNELS 형식 오류: "${alias}"의 채널 ID "${id}"가 올바르지 않습니다`);
    }
    map.set(alias, id);
  }
  if (map.size === 0) throw new Error('CHANNELS에 채널이 하나도 없습니다');
  return map;
}

export function parseApiKeys(raw: string): string[] {
  const keys = raw
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  for (const k of keys) {
    if (k.length < 32) {
      throw new Error('RELAY_API_KEYS의 각 키는 32자 이상이어야 합니다 (openssl rand -hex 32 권장)');
    }
  }
  if (keys.length === 0) throw new Error('RELAY_API_KEYS에 키가 없습니다');
  return keys;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`환경 변수 설정 오류:\n${msg}`);
  }
  const e = parsed.data;
  return {
    slackBotToken: e.SLACK_BOT_TOKEN,
    slackSigningSecret: e.SLACK_SIGNING_SECRET,
    apiKeys: parseApiKeys(e.RELAY_API_KEYS),
    channels: parseChannels(e.CHANNELS),
    port: e.PORT,
    host: e.HOST,
    rateLimitPerMin: e.RATE_LIMIT_PER_MIN,
    logLevel: e.LOG_LEVEL,
    deployChannel: e.DEPLOY_CHANNEL,
    appHome: e.MEONJALDAN_HOME ?? process.cwd(),
    githubRepo: e.GITHUB_REPO,
  };
}
