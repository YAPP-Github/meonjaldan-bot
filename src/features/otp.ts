import type { App } from '@slack/bolt';
import type { Config, OtpAccount } from '../config';
import { type TotpNow, totpNow } from '../otp/totp';
import { slackChannelLookup } from '../relay/poster';
import { resolveChannel } from '../relay/router';

/**
 * 공용 Google 계정의 2단계 인증 코드(TOTP 6자리)를 Slack에서 바로 받는다.
 * 팀원이 공용 계정에 로그인할 때 오너의 휴대폰·메일 인증을 기다리지 않게 하려는 기능이다.
 *
 *   /otp           계정이 하나면 그 코드, 여럿이면 계정 목록
 *   /otp <이름>    그 계정의 코드
 *
 * - 비밀키는 맥 미니 .env의 OTP_ACCOUNTS에만 있고, 코드는 서버에서 RFC 6238(SHA1, 30초, 6자리)로 계산한다.
 * - 답은 항상 본인에게만 보인다(ephemeral). 남은 시간이 5초 이하면 다음 코드도 함께 보여 준다.
 * - OTP_ALLOWED_USERS가 있으면 그 사람만, 없으면 이 워크스페이스 멤버(봇·게스트 제외) 누구나 쓸 수 있다.
 * - OTP_LOG_CHANNEL이 있으면 누가·언제·어느 계정 코드를 받았는지 남긴다. 기록을 못 남기면 코드를 주지 않는다.
 * - 코드와 비밀키는 어떤 로그에도 남기지 않는다.
 */

const PERSONA = { username: '먼잘단 OTP', icon_emoji: ':key:' };
/** 남은 시간이 이 초 이하면 다음 코드도 보여 준다 */
export const SHOW_NEXT_UNDER = 5;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ------------------------------------------------------------------ 계정 고르기

export type Selection =
  | { kind: 'code'; account: OtpAccount }
  | { kind: 'list' }
  | { kind: 'unknown'; name: string };

export function selectAccount(accounts: readonly OtpAccount[], text: string | undefined): Selection {
  const name = (text ?? '').trim();
  if (name === '') return accounts.length === 1 ? { kind: 'code', account: accounts[0] } : { kind: 'list' };
  const hit = accounts.find((a) => a.name.toLowerCase() === name.toLowerCase());
  return hit ? { kind: 'code', account: hit } : { kind: 'unknown', name };
}

// ------------------------------------------------------------------ 권한

/** users.info에서 쓰는 값만 */
export interface SlackUser {
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_app_user?: boolean;
  /** 멀티 채널 게스트 */
  is_restricted?: boolean;
  /** 싱글 채널 게스트 */
  is_ultra_restricted?: boolean;
  /** Slack Connect로 들어온 다른 조직 사람 */
  is_stranger?: boolean;
}

export interface AccessCheck {
  userId: string;
  /** OTP_ALLOWED_USERS. 비어 있으면 워크스페이스 멤버 누구나 */
  allowedUsers: readonly string[];
  /** 명령이 들어온 워크스페이스 */
  commandTeamId?: string;
  /** 봇이 설치된 워크스페이스 (auth.test) */
  workspaceTeamId?: string;
  /** users.info 결과. 못 받았으면 undefined (그러면 거절) */
  user?: SlackUser;
}

export function canUseOtp(c: AccessCheck): boolean {
  if (c.allowedUsers.length > 0) return c.allowedUsers.includes(c.userId);
  const u = c.user;
  if (!u || !c.workspaceTeamId) return false;
  if (c.commandTeamId !== c.workspaceTeamId || u.team_id !== c.workspaceTeamId) return false;
  return !u.deleted && !u.is_bot && !u.is_app_user && !u.is_restricted && !u.is_ultra_restricted && !u.is_stranger;
}

// ------------------------------------------------------------------ 메시지

export function codeMessage(name: string, now: TotpNow): string {
  const lines = [`:key: *${esc(name)}* Google 인증 코드`, `\`${now.code}\`  ·  ${now.remaining}초 남음`];
  if (now.remaining <= SHOW_NEXT_UNDER) {
    lines.push(`곧 바뀌어요. 다음 코드: \`${now.next}\` (${now.remaining}초 뒤부터 30초)`);
  }
  lines.push('_본인에게만 보이는 메시지예요. 코드를 채널이나 다른 곳에 붙여 넣지 마세요._');
  return lines.join('\n');
}

export function accountList(accounts: readonly OtpAccount[]): string {
  return accounts.map((a) => `\`/otp ${esc(a.name)}\``).join('\n');
}

export function listMessage(accounts: readonly OtpAccount[]): string {
  return `:key: 어느 계정의 코드가 필요한가요?\n${accountList(accounts)}`;
}

export function unknownMessage(name: string, accounts: readonly OtpAccount[]): string {
  return `\`${esc(name)}\` 계정은 없어요. 쓸 수 있는 계정:\n${accountList(accounts)}`;
}

export function auditMessage(userId: string, account: string, at: Date): string {
  const sec = Math.floor(at.getTime() / 1000);
  return `:key: <@${userId}> 님이 *${esc(account)}* 계정 Google 인증 코드를 받았어요 (<!date^${sec}^{date_short_pretty} {time_secs}|${at.toISOString()}>)`;
}

export const NOT_CONFIGURED =
  '아직 `/otp`가 설정되지 않았어요 (맥 미니 .env의 OTP_ACCOUNTS). 봇 관리자에게 문의해 주세요.';
export const DENIED = '`/otp`를 쓸 권한이 없어요. 필요하면 봇 관리자에게 요청해 주세요.';

// ------------------------------------------------------------------ 등록

export interface OtpDeps {
  now?: () => Date;
  lookup?: (name: string) => Promise<string | undefined>;
}

export function registerOtp(app: App, config: Config, deps: OtpDeps = {}): void {
  const otp = config.otp;
  const now = deps.now ?? (() => new Date());
  const lookup = deps.lookup ?? slackChannelLookup(app.client);

  let teamId: string | undefined;
  const workspaceTeam = async () => {
    if (!teamId) teamId = (await app.client.auth.test()).team_id;
    return teamId;
  };

  const allowed = async (userId: string, commandTeamId: string | undefined): Promise<boolean> => {
    const allowedUsers = otp?.allowedUsers ?? [];
    if (allowedUsers.length > 0) return canUseOtp({ userId, allowedUsers });
    const [workspaceTeamId, user] = await Promise.all([
      workspaceTeam(),
      app.client.users
        .info({ user: userId })
        .then((r) => r.user as SlackUser | undefined)
        .catch(() => undefined),
    ]);
    return canUseOtp({ userId, allowedUsers, commandTeamId, workspaceTeamId, user });
  };

  app.command('/otp', async ({ command, ack, respond }) => {
    await ack();
    const reply = (text: string) => respond({ response_type: 'ephemeral', text });
    if (!otp) {
      await reply(NOT_CONFIGURED);
      return;
    }
    const userId = command.user_id;
    try {
      if (!(await allowed(userId, command.team_id))) {
        app.logger.info(`otp: ${userId} 거절 (권한 없음)`);
        await reply(DENIED);
        return;
      }
      const sel = selectAccount(otp.accounts, command.text);
      if (sel.kind === 'list') {
        await reply(listMessage(otp.accounts));
        return;
      }
      if (sel.kind === 'unknown') {
        await reply(unknownMessage(sel.name, otp.accounts));
        return;
      }
      const account = sel.account;

      // 기록 채널을 정했다면 기록을 먼저 남기고, 못 남기면 코드를 주지 않는다. 코드 값은 기록하지 않는다.
      if (otp.logChannel) {
        const channel = await resolveChannel(otp.logChannel, config.channels, lookup).catch(() => undefined);
        const posted = channel
          ? await app.client.chat
              .postMessage({
                channel,
                text: auditMessage(userId, account.name, now()),
                unfurl_links: false,
                ...PERSONA,
              })
              .then((r) => !!r.ts)
              .catch(() => false)
          : false;
        if (!posted) {
          app.logger.error(`otp: 사용 기록 채널(${otp.logChannel})에 기록을 남기지 못해 코드를 주지 않았습니다`);
          await reply(
            `사용 기록 채널(${esc(otp.logChannel)})에 기록을 남길 수 없어서 코드를 보여 주지 않았어요. 봇 관리자에게 알려 주세요.`,
          );
          return;
        }
      }

      // 코드는 응답 직전에 계산해야 남은 시간이 정확하다.
      await reply(codeMessage(account.name, totpNow(account.key, now().getTime())));
      app.logger.info(`otp: ${userId} → ${account.name} 코드 발급`);
    } catch (err) {
      app.logger.error(`otp: 처리 실패 ${(err as Error).message}`);
      await reply('코드를 만드는 중 오류가 났어요. 잠시 뒤 다시 시도해 주세요.').catch(() => undefined);
    }
  });

  if (otp) {
    const who = otp.allowedUsers.length > 0 ? `지정 사용자 ${otp.allowedUsers.length}명` : '워크스페이스 멤버(봇·게스트 제외)';
    app.logger.info(
      `otp: 계정 ${otp.accounts.map((a) => a.name).join(', ')} · 사용 가능: ${who} · 기록 채널: ${otp.logChannel ?? '없음'}`,
    );
  }
}
