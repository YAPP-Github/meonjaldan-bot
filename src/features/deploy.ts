import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { App, BlockAction, ButtonAction } from '@slack/bolt';
import type { Config } from '../config';

/**
 * Slack에서 봇을 배포한다.
 *
 *   /deploy            main 최신 커밋과 지금 버전을 비교해 보여 주고 [배포하기] 버튼을 준다
 *   /deploy status     지금 돌고 있는 버전과 마지막 배포 기록
 *   /deploy rollback   직전 버전으로 되돌리기 버튼
 *
 * 어느 채널에서든 쓸 수 있고, 배포 기록은 /deploy를 입력한 채널에 남는다.
 * 실제 빌드·재시작은 봇 바깥의 launchd 작업(dev.meonjaldan.deploy → deploy/deploy.sh)이 한다.
 * 봇이 자기 자신을 재시작하므로, 봇 안에서 돌리면 재시작하는 순간 배포도 끊기기 때문이다.
 * 봇은 요청 파일(.deploy/request.json)을 쓰고 그 작업을 깨우기만 한다.
 */

const DEPLOY_JOB = 'dev.meonjaldan.deploy';
const SHA = /^[0-9a-f]{40}$/;
const execFileP = promisify(execFile);

export type Subcommand = 'deploy' | 'status' | 'rollback' | 'help';
export type CiState = 'success' | 'pending' | 'failure' | 'none';

export interface CommitInfo {
  sha: string;
  subject: string;
  author: string;
}

export function parseSubcommand(text: string | undefined): Subcommand {
  const t = (text ?? '').trim().toLowerCase();
  if (t === '') return 'deploy';
  if (t === 'status' || t === '상태') return 'status';
  if (t === 'rollback' || t === '되돌리기') return 'rollback';
  return 'help';
}

export function summarizeChecks(runs: { status: string; conclusion: string | null }[]): CiState {
  if (runs.length === 0) return 'none';
  if (runs.some((r) => r.status !== 'completed')) return 'pending';
  return runs.every((r) => ['success', 'skipped', 'neutral'].includes(r.conclusion ?? ''))
    ? 'success'
    : 'failure';
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const short = (sha: string) => sha.slice(0, 7);

export function commitLink(repo: string, sha: string): string {
  return `<https://github.com/${repo}/commit/${sha}|${short(sha)}>`;
}

// ------------------------------------------------------------------ GitHub (공개 저장소, 토큰 없이)

interface GhCommit {
  sha: string;
  commit: { message: string; author: { name: string } | null };
  author: { login: string } | null;
}

const toInfo = (c: GhCommit): CommitInfo => ({
  sha: c.sha,
  subject: c.commit.message.split('\n')[0] ?? '',
  author: c.author?.login ?? c.commit.author?.name ?? '알 수 없음',
});

export interface GitHub {
  commit(ref: string): Promise<CommitInfo>;
  /** base 다음부터 head까지의 커밋 (오래된 것부터) */
  between(base: string, head: string): Promise<CommitInfo[]>;
  ci(sha: string): Promise<CiState>;
}

export function githubClient(repo: string): GitHub {
  const get = async <T>(p: string): Promise<T> => {
    const r = await fetch(`https://api.github.com/repos/${repo}${p}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'meonjaldan-bot' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`GitHub API ${r.status}`);
    return (await r.json()) as T;
  };
  return {
    async commit(ref) {
      return toInfo(await get<GhCommit>(`/commits/${ref}`));
    },
    async between(base, head) {
      const r = await get<{ commits: GhCommit[] }>(`/compare/${base}...${head}`);
      return r.commits.map(toInfo);
    },
    async ci(sha) {
      const r = await get<{ check_runs: { status: string; conclusion: string | null }[] }>(
        `/commits/${sha}/check-runs`,
      );
      return summarizeChecks(r.check_runs);
    },
  };
}

// ------------------------------------------------------------------ 맥 미니 배포 상태 (파일)

export interface DeployState {
  current?: string;
  previous?: string;
  deploying: boolean;
  last?: { at: number; sha: string; user: string };
}

async function linkSha(p: string): Promise<string | undefined> {
  try {
    const v = path.basename(await fs.readlink(p));
    return SHA.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  );
}

export async function readDeployState(home: string): Promise<DeployState> {
  const dir = path.join(home, '.deploy');
  const [current, previous, locked, pending] = await Promise.all([
    linkSha(path.join(home, 'current')),
    linkSha(path.join(home, 'previous')),
    exists(path.join(dir, 'lock')),
    exists(path.join(dir, 'request.json')),
  ]);
  let last: DeployState['last'];
  try {
    const lines = (await fs.readFile(path.join(dir, 'history'), 'utf8')).trim().split('\n');
    const [at, sha, user] = (lines[lines.length - 1] ?? '').split(' ');
    if (at && sha && SHA.test(sha)) last = { at: Number(at), sha, user: user ?? '' };
  } catch {
    // 아직 배포 기록이 없다
  }
  return { current, previous, deploying: locked || pending, last };
}

export interface DeployRequest {
  action: 'deploy' | 'rollback';
  sha: string;
  user: string;
  channel: string;
  thread: string;
}

export async function writeRequest(home: string, req: DeployRequest): Promise<void> {
  const dir = path.join(home, '.deploy');
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `request.${process.pid}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(req), { mode: 0o600 });
  await fs.rename(tmp, path.join(dir, 'request.json'));
}

async function wakeDeployJob(): Promise<void> {
  const uid = process.getuid?.() ?? 501;
  await execFileP('launchctl', ['kickstart', `gui/${uid}/${DEPLOY_JOB}`]);
}

// ------------------------------------------------------------------ Slack 메시지

type Block = Record<string, unknown>;
const section = (text: string): Block => ({ type: 'section', text: { type: 'mrkdwn', text } });

export interface DeployView {
  repo: string;
  current?: string;
  head: CommitInfo;
  pending: CommitInfo[];
  ci: CiState;
  deploying: boolean;
}

/** /deploy 에 대한 답 (본인에게만 보임) */
export function deployBlocks(v: DeployView): { text: string; blocks: Block[] } {
  if (v.deploying) {
    const text = '지금 배포가 진행 중이에요. 끝난 뒤 다시 시도해 주세요.';
    return { text, blocks: [section(text)] };
  }
  const head = `${commitLink(v.repo, v.head.sha)} ${esc(v.head.subject)}`;
  if (v.current === v.head.sha) {
    const text = `이미 main 최신 버전이 돌고 있어요: ${head}`;
    return { text, blocks: [section(text)] };
  }
  const lines = [
    `*배포할 버전 (main 최신)*  ${head}`,
    `*지금 돌고 있는 버전*  ${v.current ? commitLink(v.repo, v.current) : '알 수 없음'}`,
  ];
  if (v.pending.length > 0) {
    const shown = v.pending.slice(-10).reverse();
    lines.push(
      `*새로 들어가는 커밋 ${v.pending.length}개*`,
      ...shown.map((c) => `• ${commitLink(v.repo, c.sha)} ${esc(c.subject)} — ${esc(c.author)}`),
    );
    if (v.pending.length > shown.length) lines.push(`• … 외 ${v.pending.length - shown.length}개`);
  }
  const blocks: Block[] = [section(lines.join('\n'))];
  if (v.ci === 'success') {
    blocks.push(section('CI 통과 ✅'), {
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: 'deploy_confirm',
          style: 'primary',
          text: { type: 'plain_text', text: '배포하기' },
          value: v.head.sha,
        },
      ],
    });
  } else if (v.ci === 'pending') {
    blocks.push(section('CI가 아직 끝나지 않았어요. 잠시 뒤 `/deploy`를 다시 입력해 주세요.'));
  } else {
    blocks.push(section('CI가 통과하지 않은 커밋이라 배포할 수 없어요.'));
  }
  return { text: `배포할 버전: ${short(v.head.sha)} ${v.head.subject}`, blocks };
}

export function rollbackBlocks(
  repo: string,
  current: string | undefined,
  previous: CommitInfo | undefined,
  deploying: boolean,
): { text: string; blocks: Block[] } {
  if (deploying) {
    const text = '지금 배포가 진행 중이에요. 끝난 뒤 다시 시도해 주세요.';
    return { text, blocks: [section(text)] };
  }
  if (!previous) {
    const text = '되돌릴 이전 버전이 없어요.';
    return { text, blocks: [section(text)] };
  }
  const text = [
    `*되돌릴 버전*  ${commitLink(repo, previous.sha)} ${esc(previous.subject)}`,
    `*지금 돌고 있는 버전*  ${current ? commitLink(repo, current) : '알 수 없음'}`,
  ].join('\n');
  return {
    text: `되돌릴 버전: ${short(previous.sha)}`,
    blocks: [
      section(text),
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'deploy_rollback',
            style: 'danger',
            text: { type: 'plain_text', text: '되돌리기' },
            value: previous.sha,
          },
        ],
      },
    ],
  };
}

const HELP =
  '`/deploy` — main 최신 버전 배포\n`/deploy status` — 지금 버전과 마지막 배포 기록\n`/deploy rollback` — 직전 버전으로 되돌리기';

// ------------------------------------------------------------------ 등록

export interface DeployDeps {
  github?: GitHub;
  wake?: () => Promise<void>;
}

export function registerDeploy(app: App, config: Config, version?: string, deps: DeployDeps = {}): void {
  const gh = deps.github ?? githubClient(config.githubRepo);
  const wake = deps.wake ?? wakeDeployJob;
  const repo = config.githubRepo;
  const home = config.appHome;

  // 이 워크스페이스 사람만 쓸 수 있게 한다 (Slack Connect로 들어온 다른 조직 사용자 제외).
  let teamId: string | undefined;
  const sameTeam = async (id: string | undefined) => {
    if (!teamId) teamId = (await app.client.auth.test()).team_id;
    return !!id && id === teamId;
  };

  app.command('/deploy', async ({ command, ack, respond }) => {
    await ack();
    try {
      if (!(await sameTeam(command.team_id))) {
        await respond({ response_type: 'ephemeral', text: '이 워크스페이스 멤버만 배포할 수 있어요.' });
        return;
      }
      const sub = parseSubcommand(command.text);
      const state = await readDeployState(home);
      const current = state.current ?? version;

      if (sub === 'help') {
        await respond({ response_type: 'ephemeral', text: HELP });
        return;
      }
      if (sub === 'status') {
        const cur = current ? await gh.commit(current).catch(() => undefined) : undefined;
        const lines = [
          `*지금 돌고 있는 버전*  ${current ? `${commitLink(repo, current)} ${esc(cur?.subject ?? '')}` : '알 수 없음'}`,
        ];
        if (state.last) {
          lines.push(
            `*마지막 배포*  <!date^${state.last.at}^{date_short_pretty} {time}|${new Date(state.last.at * 1000).toISOString()}>` +
              (state.last.user ? ` · <@${state.last.user}>` : ''),
          );
        }
        if (state.previous) lines.push(`*되돌릴 수 있는 버전*  ${commitLink(repo, state.previous)}`);
        if (state.deploying) lines.push('지금 배포가 진행 중이에요.');
        await respond({ response_type: 'ephemeral', text: lines.join('\n') });
        return;
      }
      if (sub === 'rollback') {
        const prev = state.previous ? await gh.commit(state.previous).catch(() => undefined) : undefined;
        const prevInfo = prev ?? (state.previous ? { sha: state.previous, subject: '', author: '' } : undefined);
        await respond({ response_type: 'ephemeral', ...rollbackBlocks(repo, current, prevInfo, state.deploying) });
        return;
      }

      const head = await gh.commit('main');
      const [pending, ci] = await Promise.all([
        current && current !== head.sha ? gh.between(current, head.sha).catch(() => []) : Promise.resolve([]),
        gh.ci(head.sha),
      ]);
      await respond({
        response_type: 'ephemeral',
        ...deployBlocks({ repo, current, head, pending, ci, deploying: state.deploying }),
      });
    } catch (err) {
      app.logger.error(`/deploy 실패: ${(err as Error).message}`);
      await respond({
        response_type: 'ephemeral',
        text: `확인 중 오류가 났어요: ${(err as Error).message}. 잠시 뒤 다시 시도해 주세요.`,
      });
    }
  });

  app.action<BlockAction<ButtonAction>>(
    { type: 'block_actions', action_id: /^deploy_(confirm|rollback)$/ },
    async ({ ack, body, action, respond, client }) => {
      await ack();
      const kind = action.action_id === 'deploy_confirm' ? 'deploy' : 'rollback';
      const sha = action.value ?? '';
      const user = body.user.id;
      const channel = body.channel?.id;
      try {
        if (!(await sameTeam(body.team?.id)) || !channel || !SHA.test(sha)) {
          await respond({ replace_original: true, text: '배포할 수 없는 요청이에요.' });
          return;
        }
        const state = await readDeployState(home);
        if (state.deploying) {
          await respond({ replace_original: true, text: '지금 배포가 진행 중이에요. 끝난 뒤 다시 시도해 주세요.' });
          return;
        }
        if (kind === 'rollback' && sha !== state.previous) {
          await respond({ replace_original: true, text: '되돌릴 버전이 바뀌었어요. `/deploy rollback`을 다시 입력해 주세요.' });
          return;
        }
        const info = await gh.commit(sha).catch(() => ({ sha, subject: '', author: '' }));
        const what = `${commitLink(repo, sha)} ${esc(info.subject)}`;
        // 배포 기록은 /deploy를 입력한 채널에 남긴다. 봇이 글을 쓸 수 없는 채널이면 시작하지 않는다.
        const start = await client.chat
          .postMessage({
            channel,
            text:
              kind === 'deploy'
                ? `:rocket: <@${user}> 님이 배포를 시작했어요: ${what}`
                : `:rewind: <@${user}> 님이 이전 버전으로 되돌리기를 시작했어요: ${what}`,
            unfurl_links: false,
          })
          .catch(() => undefined);
        if (!start?.ts) {
          await respond({
            replace_original: true,
            text: '이 채널에는 봇이 글을 쓸 수 없어서 배포를 시작하지 않았어요. 공개 채널에서 `/deploy`를 다시 입력해 주세요. (비공개 채널이면 `/invite @meonjaldan-bot` 후 사용)',
          });
          return;
        }
        await writeRequest(home, { action: kind, sha, user, channel, thread: start.ts });
        try {
          await wake();
        } catch (err) {
          await fs.rm(path.join(home, '.deploy', 'request.json'), { force: true });
          await client.chat.postMessage({
            channel,
            thread_ts: start.ts,
            text: `:x: 배포 작업을 시작하지 못했어요 (${(err as Error).message}). 맥 미니에서 \`launchctl print gui/$(id -u)/${DEPLOY_JOB}\`를 확인해 주세요.`,
          });
          throw err;
        }
        await respond({ replace_original: true, text: '시작했어요. 진행 상황은 이 채널의 스레드에 남아요.' });
      } catch (err) {
        app.logger.error(`배포 버튼 처리 실패: ${(err as Error).message}`);
        await respond({ replace_original: true, text: `배포를 시작하지 못했어요: ${(err as Error).message}` });
      }
    },
  );
}
