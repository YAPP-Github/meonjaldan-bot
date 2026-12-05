# meonjaldan-bot

먼잘단 팀 Slack 워크스페이스에 설치하는 **하나의 Slack 앱**과 그 서버입니다.
Slack 무료 플랜의 앱 개수 제한 때문에, 기능마다 앱을 따로 만들지 않고 이 앱 하나에 모읍니다.

지금 들어 있는 기능:

| 기능 | 설명 |
| --- | --- |
| 중계 API `POST /api/v1/messages` | 외부(예약 작업 등)에서 내용을 보내면 허용된 채널에 봇으로 올립니다. 아이디어 뱅크 트렌드·다이제스트가 이 방식으로 들어옵니다. |
| 보내는 이름·아이콘 바꾸기 | 요청마다 `persona`로 "아이디어 뱅크 💡"처럼 다른 이름으로 올릴 수 있습니다. |
| 멘션 핑 (예시) | 봇을 멘션하고 `ping`이라고 쓰면 답합니다. Slack 이벤트를 켜야 동작합니다. |

```
예약 작업(Claude 등) ──HTTPS + API 키──▶ Cloudflare Tunnel ──▶ 맥 미니 localhost:4736 ──▶ Slack
Slack 이벤트·명령   ──HTTPS + Slack 서명──▶      〃          ──▶      /slack/events
```

- 언어: TypeScript (Node.js 22+)
- Slack 프레임워크: [Bolt for JavaScript](https://docs.slack.dev/tools/bolt-js/) (Slack 공식)

## 중계 API

### `POST /api/v1/messages`

헤더: `Authorization: Bearer <RELAY_API_KEYS 중 하나>`, `Content-Type: application/json`

| 필드 | 필수 | 설명 |
| --- | --- | --- |
| `channel` | O | `CHANNELS`에 적은 별칭(예: `reference`) 또는 그 채널 ID |
| `text` | O | 본문. Slack mrkdwn 형식(굵게 `*글자*`, 링크 `<URL\|글자>`). 39,000자까지 |
| `replies` |  | 본 메시지 스레드에 차례로 달 답글 목록 (30개까지) |
| `thread_ts` |  | 이미 있는 메시지의 스레드에 달 때 그 메시지 `ts` |
| `persona` |  | `{ "username": "아이디어 뱅크", "icon_emoji": ":bulb:" }` 또는 `icon_url`(https) |
| `unfurl` |  | 링크 미리보기 펼치기. 기본 `false` |

```bash
curl -s https://meonjaldan-bot.kkardy.dev/api/v1/messages \
  -H "Authorization: Bearer $MEONJALDAN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "channel": "reference",
    "persona": { "username": "아이디어 뱅크", "icon_emoji": ":bulb:" },
    "text": "*트렌드 · 12월 5일 (토)*\n오늘의 결론...",
    "replies": ["*플랫폼별 상위*\n구글 한국: ..."]
  }'
```

응답

```json
{ "ok": true, "channel": "C0123456789", "ts": "1765000000.000100",
  "permalink": "https://meonjaldan.slack.com/archives/...", "replies": [{ "ts": "..." }] }
```

| 상태 | `error` | 뜻 |
| --- | --- | --- |
| 400 | `invalid_payload` | 필드 형식 오류 (`details`에 이유) |
| 401 | `unauthorized` | API 키가 없거나 틀림 |
| 403 | `channel_not_allowed` | `CHANNELS`에 없는 채널 |
| 429 | `rate_limited` | 키당 1분 요청 수 초과 (`Retry-After` 초 뒤 재시도) |
| 502 | `slack_error` | Slack이 거절함. `slack_error`에 이유(예: `not_in_channel`). 본 메시지가 이미 올라갔다면 `ts`, `replies_posted` 포함 |

### `GET /api/v1/channels`

사용할 수 있는 채널 별칭 목록을 돌려줍니다 (API 키 필요).

### `GET /healthz`

서버가 살아 있는지 확인합니다 (인증 없음).

## 처음 설정

### 1. Slack 앱 만들기

1. https://api.slack.com/apps → **Create New App** → **Paste a manifest** → 먼잘단 워크스페이스 선택
2. 이 저장소의 `manifest.json` 내용을 붙여 넣고 만들기 → **Install to Workspace**
3. 값 두 개를 챙깁니다 (어디에도 커밋하지 않기)
   - **OAuth & Permissions** → Bot User OAuth Token (`xoxb-`) → `SLACK_BOT_TOKEN`
   - **Basic Information** → Signing Secret → `SLACK_SIGNING_SECRET`
4. 글을 올릴 채널 ID 확인: Slack에서 채널 이름 클릭 → 맨 아래 채널 ID (`C`로 시작)
   - 비공개 채널이면 그 채널에서 `/invite @meonjaldan-bot`

### 2. 로컬 실행

```bash
npm ci
cp .env.example .env   # 값 채우기
openssl rand -hex 32   # RELAY_API_KEYS에 넣을 키 만들기 (호출하는 곳마다 하나씩)
npm run dev
curl http://127.0.0.1:4736/healthz
```

## 맥 미니에 배포

Cloudflare Tunnel로 외부에 연결하므로 **공유기 포트를 열 필요가 없습니다.** 서버는 `127.0.0.1`에만 열립니다.

### 한 줄 설치 (권장)

맥 미니 터미널에서 실행합니다. 코드 받기, 빌드, `.env` 만들기(Slack 값은 물어봄), launchd 등록, Cloudflare Tunnel 연결(확인 후, 설정 백업)까지 합니다. 업데이트할 때도 같은 명령을 다시 실행하면 됩니다.

```bash
curl -fsSL https://raw.githubusercontent.com/YAPP-Github/meonjaldan-bot/main/deploy/install-macmini.sh | zsh
```

처음 설치하면 마지막에 **중계 API 키**를 한 번 보여 줍니다. 예약 작업 등 호출하는 쪽에 넣을 값입니다.

### 직접 설치

```bash
# 1) 코드 받기와 빌드
git clone https://github.com/<조직>/meonjaldan-bot.git ~/meonjaldan-bot
cd ~/meonjaldan-bot
npm ci && npm run build
cp .env.example .env && chmod 600 .env   # 값 채우기
mkdir -p logs

# 2) 항상 켜 두기 (launchd)
sed "s#__REPO__#$HOME/meonjaldan-bot#g" deploy/dev.meonjaldan.bot.plist \
  > ~/Library/LaunchAgents/dev.meonjaldan.bot.plist
launchctl load -w ~/Library/LaunchAgents/dev.meonjaldan.bot.plist
curl http://127.0.0.1:4736/healthz

# 3) 외부 주소 연결 (이미 쓰는 Cloudflare Tunnel에 호스트 추가)
#    deploy/cloudflared-ingress.example.yml 참고
cloudflared tunnel route dns <터널 이름> meonjaldan-bot.kkardy.dev
# ~/.cloudflared/config.yml ingress에 호스트 추가 후 cloudflared 재시작
#    원격 관리형 터널(--token으로 실행)이면 config.yml이 아니라 Cloudflare 대시보드나
#    API(cfd_tunnel configurations)에서 ingress를 추가한다. CLI로는 ingress를 고칠 수 없다.
curl https://meonjaldan-bot.kkardy.dev/healthz
```

업데이트:

```bash
cd ~/meonjaldan-bot && git pull && npm ci && npm run build
launchctl kickstart -k gui/$(id -u)/dev.meonjaldan.bot
```

로그: `logs/out.log`, `logs/err.log`

## 보안

- **비밀값은 `.env`에만** 둡니다. 저장소는 공개이므로 토큰·키를 코드, 이슈, PR에 절대 쓰지 않습니다.
- 중계 API는 **API 키**(32자 이상, 고정 시간 비교)가 맞을 때만 받습니다. 호출하는 곳마다 키를 따로 주면 하나만 폐기하기 쉽습니다.
- **채널 허용 목록**(`CHANNELS`)에 있는 채널에만 올립니다. 키가 새도 다른 채널은 건드릴 수 없습니다.
- 키당 **1분 요청 수 제한**이 있어 도배를 막습니다.
- `/slack/events`는 Bolt가 **Slack 서명**을 검증합니다.
- 키가 샜다고 의심되면: `.env`에서 그 키를 지우고 재시작 → 호출하는 쪽에 새 키 전달.
  Slack 토큰이 샜다면 Slack 앱 설정에서 **Revoke Tokens** 후 재설치.

## 기능 추가하기

1. `src/features/<기능>.ts`에 `register<기능>(app)` 함수를 만듭니다 ([Bolt 문서](https://docs.slack.dev/tools/bolt-js/) 참고).
2. `src/features/index.ts`에 한 줄 추가합니다.
3. 필요한 권한·명령·이벤트를 `manifest.json`에 추가하고, Slack 앱 설정의 **App Manifest**에도 반영합니다.
   이벤트·슬래시 명령의 Request URL은 `https://<서버 주소>/slack/events` 입니다.
4. `npm test` 후 PR.

## 개발

```bash
npm run typecheck
npm test
```
