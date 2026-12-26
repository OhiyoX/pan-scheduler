#!/usr/bin/env bash
# Sync this repository to the NAS and (re)start the four pan-scheduler services:
# app, webdav gateway, baidu-adapter and quark-adapter.
#
# Usage:
#   NAS_HOST=nas ADMIN_PASSWORD='...' bash deploy/install-nas.sh
#   DRY_RUN=1 NAS_HOST=nas bash deploy/install-nas.sh   # print remote actions only
#
# Environment:
#   NAS_HOST             ssh alias/address, default "nas"
#   NASCODE              sudo password, passed over stdin only (never argv/logs)
#   ADMIN_PASSWORD       required when the remote .env does not exist yet
#   PUBLIC_BASE_URL      required when the remote .env does not exist yet;
#                        pure https origin, e.g. https://pan.example.com
#   AUDIT_RETENTION_DAYS optional, default 90
#   DOWNLOADS_HOST_PATH  host download root, default /srv/pan-scheduler/downloads
#   NOTIFY_WEBHOOK_URL   optional, written into a freshly generated .env
#   WEBDAV_INTERNAL_TOKEN  optional; generated when a remote .env lacks the key
#   HEALTH_URL           post-deploy probe; defaults to http://<NAS_HOST>:5277/healthz
#   DRY_RUN=1            print every remote action and do nothing remote
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "${1:-}" = "--dry-run" ]; then
  DRY_RUN=1
fi

NAS_HOST="${NAS_HOST:-nas}"
# Where the containers actually run from on the NAS: the app bind-mounts `${REMOTE_DIR}/app/core/src`,
# so this must match the running deployment or a deploy replaces the files under a live container.
REMOTE_DIR="${REMOTE_DIR:-/srv/pan-scheduler}"
DRY_RUN="${DRY_RUN:-0}"
DOWNLOADS_HOST_PATH="${DOWNLOADS_HOST_PATH:-/srv/pan-scheduler/downloads}"
NOTIFY_WEBHOOK_URL="${NOTIFY_WEBHOOK_URL:-}"

# The probe follows NAS_HOST unless HEALTH_URL is given explicitly. If NAS_HOST
# is an SSH alias that curl cannot resolve, set HEALTH_URL to the host's address.
DEFAULT_HEALTH_HOST="$NAS_HOST"
HEALTH_URL="${HEALTH_URL:-http://${DEFAULT_HEALTH_HOST}:5277/healthz}"

say() { printf '%s\n' "$*" >&2; }

# OAuth advertises PUBLIC_BASE_URL as the issuer. A path, query, fragment or
# userinfo would produce wrong metadata, so the installer accepts only a pure
# https origin. Keep this dependency-free: the operator host may not have Node.
validate_public_base_url() {
  local value="$1" rest
  case "$value" in
    https://*) ;;
    *)
      say "PUBLIC_BASE_URL 必须是 https:// 开头的纯 origin（例如 https://pan.example.com）" >&2
      return 1
      ;;
  esac
  rest="${value#https://}"
  rest="${rest%/}"
  if ! [[ "$rest" =~ ^(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?)(:([0-9]{1,5}))?$ ]]; then
    say "PUBLIC_BASE_URL 只能是 https://<主机>[:端口]，不能带路径、查询串、fragment 或用户信息" >&2
    return 1
  fi
  local port="${BASH_REMATCH[4]:-}"
  if [ -n "$port" ] && { [ "$((10#$port))" -lt 1 ] || [ "$((10#$port))" -gt 65535 ]; }; then
    say "PUBLIC_BASE_URL 端口必须在 1-65535 之间" >&2
    return 1
  fi
  return 0
}

# The remote user is not in the docker group, so docker/chown need sudo.
# NASCODE only travels to `sudo -S` over stdin; it never appears on the ssh
# command line or in any log. Dry runs only print the command.
remote_sudo() {
  local quoted
  quoted=$(printf '%q ' "$@")
  if [ "$DRY_RUN" = "1" ]; then
    say "[dry-run] ssh ${NAS_HOST} sudo ${quoted}"
    return 0
  fi
  if [ -n "${NASCODE:-}" ]; then
    printf '%s\n' "$NASCODE" | ssh "$NAS_HOST" "sudo -S -p '' ${quoted}"
  else
    ssh "$NAS_HOST" "sudo -n ${quoted}"
  fi
}

# Non-privileged remote command, always passed as one shell string.
remote() {
  if [ "$DRY_RUN" = "1" ]; then
    say "[dry-run] ssh ${NAS_HOST} $*"
    return 0
  fi
  ssh "$NAS_HOST" "$@"
}

# Keep the previous tree in .sync-old while the new containers start: the old
# containers keep serving their mounted inode, and a failed build or health
# check leaves the old tree in place. Drop it only after the deploy is verified.
cleanup_old_tree() {
  if [ "$DRY_RUN" != "1" ]; then
    remote "rm -rf '${REMOTE_DIR}/.sync-old'" || true
  fi
}

# Read one key out of a .env text, in the format compose reads on the NAS. The
# last occurrence wins, as it does for compose; surrounding quotes are stripped;
# a missing key yields nothing. Only the requested key is ever printed.
env_value() {
  local text="$1" key="$2" line value found=""
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      ''|'#'*) continue ;;
    esac
    case "$line" in
      "$key"=*) ;;
      *) continue ;;
    esac
    value="${line#*=}"
    case "$value" in
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
    esac
    found="$value"
  done <<< "$text"
  printf '%s' "$found"
  return 0
}

# Append one `KEY=value` line to the remote .env.
#
# The line is staged in a private remote temp file first (no sudo), and the
# privileged step afterwards only reads a path.
#
# Why not `printf NASCODE; printf line | sudo -S tee -a .env`: `sudo -S` takes a
# password from stdin and hands the rest to the command, but it does NOT prompt
# when the ticket is still valid (timestamp_type=global, !tty_tickets, NOPASSWD)
# -- and remote_sudo already ran sudo earlier in this script. In that case tee
# would append the NAS admin password itself as a bare line to a file that
# compose reads with env_file, which injects it into the app container. Staging
# makes the privileged command's stdin irrelevant.
append_env_line() {
  local key="$1" value="$2" staging
  if [ "$DRY_RUN" = "1" ]; then
    say "[dry-run] append ${key} to ${REMOTE_DIR}/.env via a staged temp file"
    return 0
  fi
  staging="$(remote 'umask 077; mktemp "${TMPDIR:-/tmp}/pan-scheduler-env.XXXXXX"')"
  if [ -z "$staging" ]; then
    say "无法在远端创建临时文件，未修改 ${REMOTE_DIR}/.env" >&2
    return 1
  fi
  if ! printf '\n%s=%s\n' "$key" "$value" | remote "cat > '${staging}'"; then
    remote_sudo rm -f "$staging"
    say "写入远端临时文件失败，未修改 ${REMOTE_DIR}/.env" >&2
    return 1
  fi
  if ! remote_sudo sh -c "cat '${staging}' >> '${REMOTE_DIR}/.env'; rm -f '${staging}'"; then
    say "追加 ${key} 到远端 .env 失败，请检查文件权限" >&2
    return 1
  fi
  return 0
}

# Validate a remote .env supplied on stdin. A hand-copied .env.example or a
# truncated write must never be trusted: require every required key with a
# non-empty value, APP_SECRET of at least 32 bytes, two distinct adapter tokens,
# and no `replace-...` placeholder left anywhere. Only key names are printed;
# values stay inside this process.
validate_env() {
  local line key value len
  local app_secret="" admin_password="" baidu_token="" quark_token="" public_base_url=""
  local webdav_token=""
  local saw_cr=0
  while IFS= read -r line || [ -n "$line" ]; do
    # Detect CRLF before stripping: a trailing \r would otherwise be folded
    # into the last value and compose would read it as part of the secret.
    case "$line" in
      *$'\r') saw_cr=1 ;;
    esac
    line="${line%$'\r'}"
    case "$line" in
      ''|'#'*) continue ;;
    esac
    key="${line%%=*}"
    value="${line#*=}"
    # Generated .env values are single-quoted; tolerate double quotes too.
    case "$value" in
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
    esac
    case "$value" in
      replace-*)
        say "远端 .env 校验失败：${key} 仍是 replace- 占位值" >&2
        return 1
        ;;
    esac
    case "$key" in
      APP_SECRET) app_secret="$value" ;;
      ADMIN_PASSWORD) admin_password="$value" ;;
      BAIDU_ADAPTER_TOKEN) baidu_token="$value" ;;
      QUARK_ADAPTER_TOKEN) quark_token="$value" ;;
      PUBLIC_BASE_URL) public_base_url="$value" ;;
      WEBDAV_INTERNAL_TOKEN) webdav_token="$value" ;;
    esac
  done
  if [ "$saw_cr" = "1" ]; then
    say "远端 .env 校验失败：文件使用 CRLF 换行，请转换为 LF（否则 compose 会把 \r 读进密钥）" >&2
    return 1
  fi
  if [ -z "$app_secret" ]; then
    say "远端 .env 校验失败：缺少或为空 APP_SECRET" >&2
    return 1
  fi
  if [ -z "$admin_password" ]; then
    say "远端 .env 校验失败：缺少或为空 ADMIN_PASSWORD" >&2
    return 1
  fi
  if [ -z "$baidu_token" ] || [ -z "$quark_token" ]; then
    say "远端 .env 校验失败：缺少或为空 BAIDU_ADAPTER_TOKEN / QUARK_ADAPTER_TOKEN" >&2
    return 1
  fi
  len="$(printf '%s' "$app_secret" | wc -c)"
  if [ "$len" -lt 32 ]; then
    say "远端 .env 校验失败：APP_SECRET 不足 32 字节（当前 ${len}）" >&2
    return 1
  fi
  if [ "$baidu_token" = "$quark_token" ]; then
    say "远端 .env 校验失败：BAIDU_ADAPTER_TOKEN 与 QUARK_ADAPTER_TOKEN 相同" >&2
    return 1
  fi
  # Required by the webdav service. Callers append a generated value first, so
  # an absent or empty key here means the append step did not happen.
  if [ -z "$webdav_token" ]; then
    say "远端 .env 校验失败：缺少或为空 WEBDAV_INTERNAL_TOKEN" >&2
    return 1
  fi
  len="$(printf '%s' "$webdav_token" | wc -c)"
  if [ "$len" -lt 32 ]; then
    say "远端 .env 校验失败：WEBDAV_INTERNAL_TOKEN 不足 32 字节（当前 ${len}）" >&2
    return 1
  fi
  if [ -z "$public_base_url" ]; then
    say "远端 .env 校验失败：缺少或为空 PUBLIC_BASE_URL（NODE_ENV=production 必填，例如 https://pan.example.com）" >&2
    return 1
  fi
  if ! validate_public_base_url "$public_base_url"; then
    say "远端 .env 未修改；请手工修正 PUBLIC_BASE_URL 后重试" >&2
    return 1
  fi
  return 0
}

say "==> 检查远端 Docker"
remote_sudo docker info >/dev/null

# Layout on the NAS, the same shape the an existing Docker stack stack uses: the
# source in app/, the runtime state in data/, the compose file and .env beside
# them. The images carry dependencies only; what runs is this app/ tree, mounted
# read-only into each container, so a code change is a restart, not a build.
REMOTE_APP="${REMOTE_DIR}/app"
REMOTE_DEPLOY="${REMOTE_DIR}/deploy"
# Only what a container runs or builds from. Tests, caches, docs and the
# browser extension stay in the repository.
SYNC_PATHS=(app deploy)
SYNC_EXCLUDES=(
  "--exclude=app/core/test"
  "--exclude=app/adapters/*/tests"
  "--exclude=app/webdav/tests"
  "--exclude=*/__pycache__"
  "--exclude=*.pyc"
)

# Leftovers of earlier releases: tar used to overlay the whole repository here
# and never removed anything, so the v1 Flask tree and the first v2 checkout are
LEGACY_PATHS=(
  adapters browser-extension config db docs domain frontend-new log pipeline
  ports services src test tests vendor web .gitignore .nvmrc .dockerignore
  .env.example Dockerfile Dockerfile.dev LICENSE README.md adapter-baidu
  adapter-quark package.json package-lock.json requirements-dev.txt
  requirements.txt pytest.ini notify.py scheduler.py storage.py utils.py
  web_app.py scripts webdav code
  CI-CD构建方式对比.md 前端开发启动指南.md 前端重构方案.md
  文件过滤与重命名功能设计方案.md 终端启动命令.md 项目结构与版本管理.md
)

say "==> 准备远端目录 ${NAS_HOST}:${REMOTE_DIR}"
remote "mkdir -p '${REMOTE_DIR}/data' '${REMOTE_DIR}/data/tmp' '${REMOTE_APP}' '${REMOTE_DEPLOY}'"

say "==> 同步源码 -> ${REMOTE_APP} 与 ${REMOTE_DEPLOY}"
# Wholesale: both trees are swapped for a freshly extracted copy, so a file
# deleted in the repository cannot survive here and keep running.
if [ "$DRY_RUN" = "1" ]; then
  say "[dry-run] tar -czf - ${SYNC_EXCLUDES[*]} ${SYNC_PATHS[*]} | ssh ${NAS_HOST} tar -xzf - -C ${REMOTE_DIR}/.sync-new，再切换到 app/ 与 deploy/（失败保留旧目录）"
  say "[dry-run] scp docker-compose.yaml -> ${REMOTE_DIR}/docker-compose.yaml"
else
  # Extract beside the live trees first: deleting them before the upload
  # completes would leave the running containers with no code if tar or ssh
  # fails, and "set -e" cannot undo that.
  remote "rm -rf '${REMOTE_DIR}/.sync-new' && mkdir -p '${REMOTE_DIR}/.sync-new'"
  if ! tar -czf - "${SYNC_EXCLUDES[@]}" "${SYNC_PATHS[@]}" | ssh "$NAS_HOST" "tar -xzf - -C '${REMOTE_DIR}/.sync-new'"; then
    remote "rm -rf '${REMOTE_DIR}/.sync-new'"
    say "同步源码失败，远端旧目录保持不变" >&2
    exit 1
  fi
  if ! ssh "$NAS_HOST" "bash -s -- '${REMOTE_DIR}'" <<'REMOTE_SWAP'
set -e
cd "$1" || exit 1
rm -rf .sync-old
mkdir -p .sync-old
[ ! -d app ] || mv app .sync-old/app
[ ! -d deploy ] || mv deploy .sync-old/deploy
mv .sync-new/app app
mv .sync-new/deploy deploy
rm -rf .sync-new
REMOTE_SWAP
  then
    ssh "$NAS_HOST" "bash -s -- '${REMOTE_DIR}'" <<'REMOTE_ROLLBACK' || true
cd "$1" || exit 1
[ ! -d .sync-old/app ] || { rm -rf app; mv .sync-old/app app; }
[ ! -d .sync-old/deploy ] || { rm -rf deploy; mv .sync-old/deploy deploy; }
rm -rf .sync-new .sync-old
REMOTE_ROLLBACK
    say "切换远端源码失败，已恢复原目录" >&2
    exit 1
  fi
  # The compose file is the one file that has to sit beside .env and data/.
  # Written through .new so a broken transfer cannot leave a truncated file that
  # the next `up` would refuse.
  ssh "$NAS_HOST" "cat > '${REMOTE_DIR}/docker-compose.yaml.new'" < docker-compose.yaml
  remote "mv -f '${REMOTE_DIR}/docker-compose.yaml.new' '${REMOTE_DIR}/docker-compose.yaml'"
fi

# The clean-up runs after the upload, so a failed copy leaves the previous tree
# intact. `bash -s` because the NAS login shell is zsh, where an unmatched glob
# is an error and would abort the whole deploy.
say "==> 清理同步残留（一次性）"
if [ "$DRY_RUN" = "1" ]; then
  say "[dry-run] 删除 ${REMOTE_DIR} 下的旧文件：${LEGACY_PATHS[*]} docker-compose.yaml.bak-*，以及 ' --grep=' 与 'how f4c6ac6…' 两个误建文件"
else
  ssh "$NAS_HOST" "bash -s -- '${REMOTE_DIR}'" <<REMOTE_PRUNE
cd "\$1" || exit 1
shopt -s nullglob
for p in ${LEGACY_PATHS[*]} docker-compose.yaml.bak-*; do rm -rf -- "\$p"; done
rm -f -- ' --grep=' how\ f4c6ac6* 2>/dev/null
REMOTE_PRUNE
fi

say "==> 远端 .env"
# First boot only: generate the app secret and both adapter tokens locally,
# take ADMIN_PASSWORD from the environment, and stream the file over a single
# stdin heredoc into .env.new, then rename it into place so an interrupted
# transfer can never leave a truncated .env that later runs would trust.
# Secrets are never echoed and never appear in argv. An existing .env is read
# once and validated; it is never rewritten, so redeploys cannot rotate
# credentials by accident.
if [ "$DRY_RUN" = "1" ]; then
  say "[dry-run] if ${REMOTE_DIR}/.env exists: append WEBDAV_INTERNAL_TOKEN when the key is absent (value staged in a remote temp file, so the sudo password cannot be appended), then read it once and validate (APP_SECRET >= 32 bytes, WEBDAV_INTERNAL_TOKEN >= 32 bytes, adapter tokens non-empty and distinct, PUBLIC_BASE_URL a pure https origin, no replace- placeholders; a DOWNLOADS_HOST_PATH in that .env wins for the .webdav directory); otherwise generate APP_SECRET, adapter tokens and WEBDAV_INTERNAL_TOKEN locally, require PUBLIC_BASE_URL, and stream .env.new over stdin (umask 077, chmod 600, mv into place)"
else
  if ssh "$NAS_HOST" "test -f '${REMOTE_DIR}/.env'"; then
    # The webdav gateway needs a token shared with the core, and that key did
    # not exist in .env files written before it. It is appended before the
    # validation below, and only when the key is absent, so a redeploy never
    # rotates a secret. append_env_line stages the value in a remote temp file,
    # so the sudo password can never be appended by mistake.
    if remote_sudo grep -q '^WEBDAV_INTERNAL_TOKEN=' "${REMOTE_DIR}/.env"; then
      say "远端 .env 已有 WEBDAV_INTERNAL_TOKEN，保持不变"
    else
      if ! command -v openssl >/dev/null 2>&1; then
        say "本机需要 openssl 来生成密钥" >&2
        exit 1
      fi
      WEBDAV_TOKEN="$(openssl rand -hex 32)"
      if ! append_env_line WEBDAV_INTERNAL_TOKEN "$WEBDAV_TOKEN"; then
        unset WEBDAV_TOKEN
        exit 1
      fi
      unset WEBDAV_TOKEN
      say "已向远端 .env 追加 WEBDAV_INTERNAL_TOKEN（值未输出）"
    fi
    env_text="$(remote_sudo cat "${REMOTE_DIR}/.env")"
    if ! validate_env <<< "$env_text"; then
      unset env_text
      # Never suggest deleting an existing .env: regenerating it rotates
      # APP_SECRET, and every credential encrypted with the old secret becomes
      # undecryptable (accounts must be re-authorised).
      say "未修改远端 .env 的其余内容；请按上面的提示修正后重试（添加 PUBLIC_BASE_URL='https://<公开域名>'；WEBDAV_INTERNAL_TOKEN 需 32 字节以上随机值；不要删除 .env，APP_SECRET 变化会使已加密的网盘凭据无法解密）" >&2
      exit 1
    fi
    # compose on the NAS interpolates DOWNLOADS_HOST_PATH from this same .env,
    # so the writable .webdav directory has to be created where that value
    # points -- not where the local default or the operator's environment says.
    # A mismatch would leave dockerd creating the real path as root while every
    # fetch fails with EACCES behind four green healthchecks.
    env_downloads="$(env_value "$env_text" DOWNLOADS_HOST_PATH)"
    unset env_text
    if [ -n "$env_downloads" ]; then
      DOWNLOADS_HOST_PATH="$env_downloads"
      say "远端 .env 的 DOWNLOADS_HOST_PATH=${DOWNLOADS_HOST_PATH}（.webdav 目录将建在这里）"
    fi
    unset env_downloads
    say "远端 .env 校验通过，保持不变"
  else
    if [ -z "${ADMIN_PASSWORD:-}" ]; then
      say "首次部署需要设置 ADMIN_PASSWORD 环境变量（不会写入日志）；请设置后重试" >&2
      exit 1
    fi
    if [ -z "${PUBLIC_BASE_URL:-}" ]; then
      say "首次部署需要设置 PUBLIC_BASE_URL（纯 https origin，如 https://pan.example.com）；请设置后重试" >&2
      exit 1
    fi
    PUBLIC_BASE_URL="${PUBLIC_BASE_URL%/}"
    if ! validate_public_base_url "$PUBLIC_BASE_URL"; then
      exit 1
    fi
    AUDIT_RETENTION_DAYS="${AUDIT_RETENTION_DAYS:-90}"
    case "$AUDIT_RETENTION_DAYS" in
      ''|*[!0-9]*)
        say "AUDIT_RETENTION_DAYS 必须是非负整数" >&2
        exit 1
        ;;
    esac
    case "$ADMIN_PASSWORD" in
      *$'\n'*|*$'\r'*|*"'"*)
        say "ADMIN_PASSWORD 不能包含换行或单引号" >&2
        exit 1
        ;;
    esac
    case "$NOTIFY_WEBHOOK_URL" in
      *$'\n'*|*$'\r'*|*"'"*)
        say "NOTIFY_WEBHOOK_URL 不能包含换行或单引号" >&2
        exit 1
        ;;
    esac
    case "$DOWNLOADS_HOST_PATH" in
      *$'\n'*|*$'\r'*|*"'"*)
        say "DOWNLOADS_HOST_PATH 不能包含换行或单引号" >&2
        exit 1
        ;;
    esac
    if ! command -v openssl >/dev/null 2>&1; then
      say "本机需要 openssl 来生成密钥" >&2
      exit 1
    fi
    APP_SECRET="$(openssl rand -hex 32)"
    BAIDU_ADAPTER_TOKEN="$(openssl rand -hex 32)"
    QUARK_ADAPTER_TOKEN="$(openssl rand -hex 32)"
    WEBDAV_TOKEN="$(openssl rand -hex 32)"
    ssh "$NAS_HOST" "umask 077; cat > '${REMOTE_DIR}/.env.new' && chmod 600 '${REMOTE_DIR}/.env.new' && mv -f '${REMOTE_DIR}/.env.new' '${REMOTE_DIR}/.env'" <<EOF
APP_SECRET='${APP_SECRET}'
ADMIN_PASSWORD='${ADMIN_PASSWORD}'
PROVIDERS=baidu,quark
BAIDU_ADAPTER_URL='http://baidu-adapter:8099'
BAIDU_ADAPTER_TOKEN='${BAIDU_ADAPTER_TOKEN}'
QUARK_ADAPTER_URL='http://quark-adapter:8099'
QUARK_ADAPTER_TOKEN='${QUARK_ADAPTER_TOKEN}'
WEBDAV_INTERNAL_TOKEN='${WEBDAV_TOKEN}'
UPLOAD_ROOTS=/data/tmp
UPLOAD_MAX_BYTES=2147483648
DOWNLOADS_HOST_PATH='${DOWNLOADS_HOST_PATH}'
NOTIFY_WEBHOOK_URL='${NOTIFY_WEBHOOK_URL}'
PUBLIC_BASE_URL='${PUBLIC_BASE_URL}'
AUDIT_RETENTION_DAYS='${AUDIT_RETENTION_DAYS}'
TZ=Asia/Shanghai
EOF
    unset APP_SECRET BAIDU_ADAPTER_TOKEN QUARK_ADAPTER_TOKEN WEBDAV_TOKEN ADMIN_PASSWORD
    say "已原子写入远端 .env（.env.new → mv，0600，内容未输出）"
  fi
fi

# CODE_DIR belonged to a layout this script no longer produces.
if [ "$DRY_RUN" != "1" ]; then
  ssh "$NAS_HOST" "f='${REMOTE_DIR}/.env'; grep -q '^CODE_DIR=' \"\$f\" && sed -i '/^CODE_DIR=/d' \"\$f\" || true"
fi

# The image no longer pins the code, so the commit and the build time travel in
# .env and reach the container as environment. Both keys are replaced in place on
# every deploy; everything else in that file is left alone.
if [ "$DRY_RUN" = "1" ]; then
  say "[dry-run] 远端 .env 写入 RELEASE_COMMIT/RELEASE_BUILD_TIME"
else
  RELEASE_COMMIT_VALUE="${RELEASE_COMMIT:-$(git rev-parse HEAD 2>/dev/null || printf 'unknown')}"
  RELEASE_TIME_VALUE="${RELEASE_BUILT_AT:-$(date +%s%3N 2>/dev/null || printf '')}"
  printf '%s\n' "RELEASE_COMMIT='${RELEASE_COMMIT_VALUE}'" "RELEASE_BUILD_TIME='${RELEASE_TIME_VALUE}'" \
    | ssh "$NAS_HOST" "f='${REMOTE_DIR}/.env'; tmp=\"\$f.new\"; { grep -vE '^(RELEASE_COMMIT|RELEASE_BUILD_TIME)=' \"\$f\" || true; cat; } > \"\$tmp\"; chmod 600 \"\$tmp\"; mv -f \"\$tmp\" \"\$f\""
fi

say "==> 修正属主为 1002:10"
remote_sudo chown -R 1002:10 "${REMOTE_DIR}"

say "==> 准备 WebDAV 下载暂存目录"
# The core stages every Gateway GET under /downloads/.webdav and the webdav
# container reads it from the same absolute path. The parent /downloads stays
# read-only inside that container, so this subtree is the only writable part:
# its 1 h fetch timer can delete its own staging files and nothing else. A
# bind mount of a missing host path is created as root, so the directory is made
# here and handed to 1002:10 (the container user) before compose starts.
WEBDAV_DOWNLOAD_DIR="${DOWNLOADS_HOST_PATH%/}/.webdav"
remote_sudo mkdir -p "${WEBDAV_DOWNLOAD_DIR}"
remote_sudo chown 1002:10 "${WEBDAV_DOWNLOAD_DIR}"

say "==> 构建并启动容器"
# The release identity is written into .env above as RELEASE_COMMIT/
# RELEASE_BUILD_TIME; compose passes them into the app container as runtime
# GIT_COMMIT/BUILD_TIME_MS (see docker-compose.yaml and docs/RELEASE.md).
# Neither is a secret; both are needed or /version can only say "unknown".
RELEASE_COMMIT="${RELEASE_COMMIT:-$(git rev-parse HEAD 2>/dev/null || printf 'unknown')}"
RELEASE_BUILT_AT="${RELEASE_BUILT_AT:-$(date +%s%3N 2>/dev/null || printf '')}"
say "==> 构建版本：commit ${RELEASE_COMMIT} · 构建时间 ${RELEASE_BUILT_AT:-未标注}"
# --wait/--wait-timeout bound startup: a never-healthy adapter fails the run
# instead of hanging indefinitely.
if ! remote_sudo env GIT_COMMIT="${RELEASE_COMMIT}" BUILD_TIME_MS="${RELEASE_BUILT_AT}" docker compose --project-directory "${REMOTE_DIR}" -f "${REMOTE_DIR}/docker-compose.yaml" up -d --build --wait --force-recreate --wait-timeout 600; then
  say "（发布身份：GIT_COMMIT=${RELEASE_COMMIT} BUILD_TIME_MS=${RELEASE_BUILT_AT:-空}）" >&2
  say "启动失败，最近状态：" >&2
  remote_sudo docker compose --project-directory "${REMOTE_DIR}" -f "${REMOTE_DIR}/docker-compose.yaml" ps >&2 || true
  exit 1
fi

say "==> 校验四个服务健康状态"
# The HTTP probe below only proves the app answers on the published port; this
# asserts every container's own healthcheck, the webdav gateway and both
# adapters included.
if [ "$DRY_RUN" = "1" ]; then
  say "[dry-run] docker inspect -f '{{.State.Health.Status}}' pan-scheduler-{app,webdav,baidu-adapter,quark-adapter}-1（必须全部 healthy）"
else
  attempt=1
  unhealthy=""
  while [ "$attempt" -le 30 ]; do
    unhealthy=""
    for svc in app webdav baidu-adapter quark-adapter; do
      status="$(remote_sudo docker inspect -f '{{.State.Health.Status}}' "pan-scheduler-${svc}-1" 2>/dev/null || printf 'missing')"
      if [ "$status" != "healthy" ]; then
        unhealthy="${unhealthy} ${svc}=${status}"
      fi
    done
    if [ -z "$unhealthy" ]; then
      break
    fi
    say "容器未就绪：${unhealthy# }（${attempt}/30）"
    attempt=$((attempt + 1))
    sleep 2
  done
  if [ -n "$unhealthy" ]; then
    say "容器健康检查失败：${unhealthy# }" >&2
    exit 1
  fi
  say "app、webdav、baidu-adapter、quark-adapter 均为 healthy"
fi

say "==> 健康检查 ${HEALTH_URL}"
if [ "$DRY_RUN" = "1" ]; then
  say "[dry-run] curl -fsS ${HEALTH_URL}"
  exit 0
fi
VERSION_URL="${HEALTH_URL%/healthz}/version"
attempt=1
while [ "$attempt" -le 30 ]; do
  if body="$(curl -fsS "$HEALTH_URL" 2>/dev/null)"; then
    printf '%s\n' "$body"
    # The release rule (docs/RELEASE.md) says a deploy must be able to name
    # itself. Assert it here instead of discovering later that the image says
    # "unknown" because the runtime GIT_COMMIT never arrived.
    version_body="$(curl -fsS "$VERSION_URL" 2>/dev/null || true)"
    if [ -z "$version_body" ]; then
      say "警告：$VERSION_URL 不可读，无法核对线上 commit" >&2
      cleanup_old_tree
      exit 0
    fi
    printf '==> 线上版本 %s\n' "$version_body"
    served_commit="$(printf '%s' "$version_body" | grep -o '"commit":"[^"]*"' | head -1 | cut -d'"' -f4)"
    if [ "$served_commit" != "$RELEASE_COMMIT" ]; then
      say "线上 commit（${served_commit:-空}）与本次构建（${RELEASE_COMMIT}）不一致：镜像没带对版本，检查 .env 的 RELEASE_COMMIT 与 compose 环境变量" >&2
      exit 1
    fi
    cleanup_old_tree
    exit 0
  fi
  say "健康检查未就绪（${attempt}/30），2 秒后重试"
  attempt=$((attempt + 1))
  sleep 2
done
say "健康检查失败：${HEALTH_URL}" >&2
exit 1
