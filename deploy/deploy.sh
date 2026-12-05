#!/bin/zsh
# 맥 미니에서 먼잘단 봇을 배포·되돌리는 스크립트.
#
#   deploy.sh               .deploy/request.json 요청을 처리한다 (Slack /deploy 버튼 → launchd dev.meonjaldan.deploy)
#   deploy.sh --bootstrap   지금 checkout(HEAD)으로 릴리스를 만들고 current를 바꾼다 (설치 스크립트용, 재시작·Slack 알림 없음)
#
# 폴더 구조 ($MEONJALDAN_HOME, 기본 ~/meonjaldan-bot)
#   .env                비밀값 (릴리스마다 심볼릭 링크로 연결)
#   releases/<커밋>/     커밋마다 따로 빌드한 폴더 (REVISION 파일에 커밋 SHA)
#   current → releases/<커밋>    launchd가 실행하는 버전
#   previous → releases/<커밋>   직전 버전 (/deploy rollback 대상)
#   .deploy/            요청·잠금·기록(history)
#   logs/deploy.log     배포 로그
#
# 배포 순서: GitHub main 확인 → CI 성공 확인 → 새 폴더에 빌드 → current 전환·재시작 → healthz로 새 버전 확인
#            → 실패하면 직전 버전으로 자동 복귀. 지금 돌고 있는 폴더는 건드리지 않는다.

set -u -o pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if [ -s "$HOME/.nvm/nvm.sh" ]; then set +u; source "$HOME/.nvm/nvm.sh" >/dev/null; set -u; fi

APP="${MEONJALDAN_HOME:-$HOME/meonjaldan-bot}"
REL="$APP/releases"
STATE="$APP/.deploy"
LOG="$APP/logs/deploy.log"
BOT_LABEL="dev.meonjaldan.bot"
REPO_SLUG="${GITHUB_REPO:-YAPP-Github/meonjaldan-bot}"
KEEP_RELEASES=5
mkdir -p "$REL" "$STATE" "$APP/logs"

PORT=$(grep -E '^PORT=' "$APP/.env" 2>/dev/null | cut -d= -f2)
PORT=${PORT:-4736}

log() { print -r -- "[$(date '+%F %T')] $*" >> "$LOG"; }

# ---------------------------------------------------------------- Slack 알림 (요청에 채널이 있을 때만)
REQ_CHANNEL="" REQ_THREAD="" REQ_USER=""
notify() { # notify <mrkdwn 텍스트>
  log "notify: ${1%%$'\n'*}"
  [ -n "$REQ_CHANNEL" ] || return 0
  SLACK_TOKEN="$(grep -E '^SLACK_BOT_TOKEN=' "$APP/.env" | cut -d= -f2-)" \
  CH="$REQ_CHANNEL" TS="$REQ_THREAD" TEXT="$1" python3 -I -c '
import json, os, urllib.request
b = {"channel": os.environ["CH"], "text": os.environ["TEXT"], "unfurl_links": False}
if os.environ.get("TS"): b["thread_ts"] = os.environ["TS"]
r = urllib.request.Request("https://slack.com/api/chat.postMessage", data=json.dumps(b).encode(),
    headers={"Authorization": "Bearer " + os.environ["SLACK_TOKEN"], "Content-Type": "application/json; charset=utf-8"})
res = json.load(urllib.request.urlopen(r, timeout=15))
if not res.get("ok"): print("slack error:", res.get("error"))
' >> "$LOG" 2>&1 || log "Slack 알림 실패"
}

link() { print -r -- "<https://github.com/$REPO_SLUG/commit/$1|${1[1,7]}>"; }

# ---------------------------------------------------------------- 잠금 (한 번에 하나만)
LOCK="$STATE/lock"
acquire_lock() {
  if mkdir "$LOCK" 2>/dev/null; then print $$ > "$LOCK/pid"; return 0; fi
  local pid; pid=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then return 1; fi
  rm -rf "$LOCK" && mkdir "$LOCK" 2>/dev/null && print $$ > "$LOCK/pid"
}

# ---------------------------------------------------------------- 도우미
link_sha() { # link_sha current|previous → 커밋 SHA (없으면 빈 값)
  [ -L "$APP/$1" ] || return 0
  local v; v=$(basename "$(readlink "$APP/$1")")
  [[ "$v" =~ '^[0-9a-f]{40}$' ]] && print -r -- "$v"
}

ci_ok() { # GitHub Actions 결과가 모두 성공이면 0
  curl -fsS -m 15 -H 'Accept: application/vnd.github+json' -H 'User-Agent: meonjaldan-deploy' \
    "https://api.github.com/repos/$REPO_SLUG/commits/$1/check-runs" 2>>"$LOG" | python3 -I -c '
import json, sys
runs = json.load(sys.stdin).get("check_runs", [])
ok = runs and all(r["status"] == "completed" and r["conclusion"] in ("success", "skipped", "neutral") for r in runs)
sys.exit(0 if ok else 1)'
}

BUILD_LOG="$STATE/last-build.log"
build_release() { # build_release <sha> — releases/<sha>에 빌드 (이미 있으면 그대로 사용)
  local sha=$1 dir="$REL/$1" tmp="$REL/.tmp-$1"
  [ -f "$dir/.ready" ] && { log "릴리스 재사용: $sha"; return 0; }
  rm -rf "$tmp" && mkdir -p "$tmp"
  : > "$BUILD_LOG"
  {
    git -C "$APP" archive "$sha" | tar -x -C "$tmp" &&
    print -r -- "$sha" > "$tmp/REVISION" &&
    ln -s ../../.env "$tmp/.env" &&
    (cd "$tmp" && npm ci --no-audit --no-fund && npm run build)
  } >> "$BUILD_LOG" 2>&1
  local rc=$?
  cat "$BUILD_LOG" >> "$LOG"
  if [ $rc -ne 0 ]; then rm -rf "$tmp"; return 1; fi
  touch "$tmp/.ready" && rm -rf "$dir" && mv "$tmp" "$dir"
}

switch_to() { # switch_to <sha> — current를 바꾸고 봇 재시작
  ln -sfh "releases/$1" "$APP/current"
  launchctl kickstart -k "gui/$(id -u)/$BOT_LABEL" >> "$LOG" 2>&1
}

healthy() { # healthy <sha> — 30초 안에 healthz가 그 버전을 돌려주면 0
  local i v
  for i in {1..30}; do
    v=$(curl -fsS -m 3 "http://127.0.0.1:$PORT/healthz" 2>/dev/null |
      python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("version",""))' 2>/dev/null)
    [ "$v" = "$1" ] && return 0
    sleep 1
  done
  return 1
}

prune() { # 최근 릴리스 몇 개와 current·previous만 남긴다
  local cur prev n=0 d
  cur=$(link_sha current); prev=$(link_sha previous)
  for d in $(ls -t "$REL" 2>/dev/null); do
    [[ "$d" == .* ]] && continue
    n=$((n + 1))
    [ "$d" = "$cur" ] || [ "$d" = "$prev" ] || [ $n -le $KEEP_RELEASES ] && continue
    rm -rf "$REL/$d" && log "오래된 릴리스 삭제: $d"
  done
}

fail() { notify ":x: $1"; exit 1; }

build_tail() { tail -n 15 "$BUILD_LOG" | sed 's/```//g'; }

# ---------------------------------------------------------------- --bootstrap (설치 스크립트)
if [ "${1:-}" = "--bootstrap" ]; then
  acquire_lock || { print "다른 배포가 진행 중입니다." >&2; exit 1; }
  trap 'rm -rf "$LOCK"' EXIT
  SHA=$(git -C "$APP" rev-parse HEAD) || exit 1
  log "bootstrap: $SHA"
  build_release "$SHA" || { tail -n 30 "$BUILD_LOG" >&2; exit 1; }
  CUR=$(link_sha current)
  if [ "$CUR" != "$SHA" ]; then
    [ -n "$CUR" ] && ln -sfh "releases/$CUR" "$APP/previous"
    ln -sfh "releases/$SHA" "$APP/current"
    print "$(date +%s) $SHA install" >> "$STATE/history"
  fi
  prune
  exit 0
fi

# ---------------------------------------------------------------- Slack 요청 처리
REQ="$STATE/request.json"
[ -f "$REQ" ] || { log "요청 파일이 없어 종료"; exit 0; }
if ! acquire_lock; then log "다른 배포가 진행 중이라 이번 요청은 대기"; exit 0; fi
trap 'rm -rf "$LOCK"' EXIT

eval "$(python3 -I -c '
import json, re, shlex, sys
d = json.load(open(sys.argv[1]))
rules = {"action": r"deploy|rollback", "sha": r"[0-9a-f]{40}", "user": r"[UW][A-Z0-9]+",
         "channel": r"[CG][A-Z0-9]+", "thread": r"[0-9]+\.[0-9]+"}
for k, pat in rules.items():
    v = str(d.get(k, ""))
    if not re.fullmatch(pat, v): v = ""
    print("REQ_%s=%s" % (k.upper(), shlex.quote(v)))
' "$REQ")"
rm -f "$REQ"
[ -n "$REQ_ACTION" ] && [ -n "$REQ_SHA" ] || fail "요청 형식이 올바르지 않아요."
log "요청: $REQ_ACTION $REQ_SHA by $REQ_USER"

STARTED=$(date +%s)
CUR=$(link_sha current)

if [ "$REQ_ACTION" = "rollback" ]; then
  PREV=$(link_sha previous)
  [ -n "$PREV" ] && [ "$PREV" = "$REQ_SHA" ] && [ -f "$REL/$PREV/.ready" ] || fail "되돌릴 이전 버전이 없어요."
  switch_to "$PREV"
  if healthy "$PREV"; then
    [ -n "$CUR" ] && ln -sfh "releases/$CUR" "$APP/previous"
    print "$(date +%s) $PREV $REQ_USER" >> "$STATE/history"
    notify ":white_check_mark: 되돌리기 완료: $(link "$PREV") ($(( $(date +%s) - STARTED ))초)"
    exit 0
  fi
  [ -n "$CUR" ] && switch_to "$CUR" && healthy "$CUR" &&
    fail "이전 버전이 정상적으로 뜨지 않아 원래 버전 $(link "$CUR")(으)로 돌아왔어요."
  fail "되돌리기에 실패했고 원래 버전도 뜨지 않아요. 맥 미니에서 logs/err.log를 확인해 주세요."
fi

# deploy
git -C "$APP" fetch -q origin main >> "$LOG" 2>&1 || fail "GitHub에서 코드를 받지 못했어요."
git -C "$APP" merge-base --is-ancestor "$REQ_SHA" origin/main 2>/dev/null || fail "main 브랜치에 없는 커밋이라 배포하지 않았어요."
ci_ok "$REQ_SHA" || fail "CI가 통과하지 않은 커밋이라 배포하지 않았어요."
[ "$REQ_SHA" = "$CUR" ] && { notify "이미 이 버전이 돌고 있어요: $(link "$REQ_SHA")"; exit 0; }

build_release "$REQ_SHA" || fail "빌드에 실패해서 배포하지 않았어요. 지금 버전은 그대로예요.
\`\`\`
$(build_tail)
\`\`\`"

switch_to "$REQ_SHA"
if healthy "$REQ_SHA"; then
  [ -n "$CUR" ] && ln -sfh "releases/$CUR" "$APP/previous"
  print "$(date +%s) $REQ_SHA $REQ_USER" >> "$STATE/history"
  git -C "$APP" merge --ff-only -q "$REQ_SHA" >> "$LOG" 2>&1 || log "checkout fast-forward 생략"
  prune
  notify ":white_check_mark: 배포 완료: $(link "$REQ_SHA") ($(( $(date +%s) - STARTED ))초)"
  exit 0
fi

ERR_TAIL=$(tail -n 15 "$APP/logs/err.log" 2>/dev/null | grep -viE 'xox[a-z]-|secret|token' | sed 's/```//g')
if [ -n "$CUR" ]; then
  switch_to "$CUR"
  if healthy "$CUR"; then
    fail "새 버전이 정상적으로 뜨지 않아 이전 버전 $(link "$CUR")(으)로 되돌렸어요.
\`\`\`
${ERR_TAIL:-오류 로그 없음}
\`\`\`"
  fi
fi
fail "새 버전이 뜨지 않았고 이전 버전으로도 돌아가지 못했어요. 맥 미니에서 logs/err.log를 확인해 주세요."
