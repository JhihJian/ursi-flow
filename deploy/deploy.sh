#!/usr/bin/env bash
# ursi-flow 单机发布：构建、渲染配置、安装服务单元、重启、冒烟。
# 用法：deploy/deploy.sh [--rev <提交或分支>] [--no-build]
#   --rev <rev>  可选，检出指定提交或分支后再发布；缺省直接发布当前目录
#   --no-build   跳过构建，只重渲染配置并重启（改配置时用）
# Linux 用 systemd 用户单元，macOS 用 launchd 用户代理。
# 参数：复制 deploy/deploy.env.example 为 ~/.ursi/deploy/deploy.env 后按需修改。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# macOS 非交互 SSH 的 PATH 不含 Homebrew，构建期需要 node/npm/cargo；
# node@24 是 keg-only，必须排在 /opt/homebrew/bin 里的 node@22 前面。
if [ "$(uname -s)" = Darwin ]; then
  PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
  export PATH
fi

# 本机覆盖放树外：发布树是 git 检出，树内的 deploy.env 不跟它走。
if [ -f "$HOME/.ursi/deploy/deploy.env" ]; then . "$HOME/.ursi/deploy/deploy.env"; fi

NODE="${NODE:-$(command -v node || true)}"
CADDY="${CADDY:-$(command -v caddy || true)}"
URSI_HOME="${URSI_HOME:-$HOME/.ursi}"
ENTRY_ADDR="${ENTRY_ADDR:-:8095}"
BACKEND_HOST="${BACKEND_HOST:-127.0.0.1}"
TODO_PORT="${TODO_PORT:-8090}"
SSH_PORT="${SSH_PORT:-8091}"
FLOW_PORT="${FLOW_PORT:-8094}"
PI_WEB_PORT="${PI_WEB_PORT:-8093}"
AGY_WEB_PORT="${AGY_WEB_PORT:-8096}"
PANE_WEB_PORT="${PANE_WEB_PORT:-8101}"
FS_PORT="${FS_PORT:-8199}"
REVIEW_PORT="${REVIEW_PORT:-8097}"
KB_PORT="${KB_PORT:-8098}"
ROUTER_PORT="${ROUTER_PORT:-8099}"
DRAW_PORT="${DRAW_PORT:-8100}"
# launchd 单元里的 PATH：后台代理不继承登录 shell 的环境。
SERVICE_PATH="${SERVICE_PATH:-/opt/homebrew/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"

ENTRY_CONFIG="$URSI_HOME/deploy/Caddyfile"
# 冒烟通过后记下版本，回滚从这里取上一条。
HISTORY="$URSI_HOME/deploy/releases.log"
SERVICES=(
  entry
  todo-web
  tmux-web
  flow-web
  pi-web
  agy-web
  pane-web
  fs-web
  review-web
  kb-web
  router-web
  draw-web
)
BACKEND_PORTS=("$TODO_PORT" "$SSH_PORT" "$FLOW_PORT" "$PI_WEB_PORT" "$AGY_WEB_PORT" "$PANE_WEB_PORT" "$FS_PORT" "$REVIEW_PORT" "$KB_PORT" "$ROUTER_PORT" "$DRAW_PORT")

REV=""
NO_BUILD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --rev)
      [ $# -ge 2 ] || { echo "缺少参数值：$1" >&2; exit 2; }
      REV="$2"
      shift 2
      ;;
    --no-build) NO_BUILD=1; shift ;;
    --force) shift ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

case "$(uname -s)" in
  Linux)
    SUPERVISOR=systemd
    SERVICE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    TEMPLATE_DIR="$ROOT/deploy/units"
    ;;
  Darwin)
    SUPERVISOR=launchd
    SERVICE_DIR="$HOME/Library/LaunchAgents"
    TEMPLATE_DIR="$ROOT/deploy/launchd"
    LAUNCHD_DOMAIN="user/$(id -u)"
    ;;
  *)
    echo "不支持的系统：$(uname -s)，本脚本只支持 Linux（systemd）与 macOS（launchd）" >&2
    exit 1
    ;;
esac

log() { printf '\n== %s\n' "$*"; }
fail() { echo "失败：$*" >&2; exit 1; }
is_systemd() { [ "$SUPERVISOR" = systemd ]; }

# 服务标识与单元/模板路径：systemd 用 *.service，launchd 用 com.ursi.*.plist。
service_id() { is_systemd && echo "ursi-$1.service" || echo "com.ursi.$1"; }
service_file() { is_systemd && service_id "$1" || echo "$(service_id "$1").plist"; }
service_path() { echo "$SERVICE_DIR/$(service_file "$1")"; }
service_template() { echo "$TEMPLATE_DIR/$(service_file "$1")"; }
systemd_units() {
  local name
  for name in "${SERVICES[@]}"; do service_id "$name"; done
}

TEMPLATE_VARS=(
  ROOT NODE CADDY ENTRY_CONFIG URSI_HOME SERVICE_PATH ENTRY_ADDR BACKEND_HOST
  TODO_PORT SSH_PORT FLOW_PORT PI_WEB_PORT AGY_WEB_PORT FS_PORT REVIEW_PORT
  KB_PORT ROUTER_PORT DRAW_PORT PANE_WEB_PORT
)

# 单元与 Caddyfile 里的 @VAR@ 占位符渲染。
render() {
  local src="$1" dst="$2" args=() k
  for k in "${TEMPLATE_VARS[@]}"; do
    args+=(-e "s|@$k@|${!k}|g")
  done
  sed "${args[@]}" "$src" >"$dst"
}

# 发布锁：两个 deploy.sh 同时跑会互相清空 node_modules。
# flock 是 util-linux 的，macOS 没有，用 mkdir 的原子性做互斥，残锁靠 pid 探活清理。
LOCK_DIR=""
acquire_lock() {
  LOCK_DIR="$URSI_HOME/deploy/.lock"
  mkdir -p "$(dirname "$LOCK_DIR")"
  local pid
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    # 老版本 flock 留下的是普通文件，不是目录，直接清掉重试
    if [ ! -d "$LOCK_DIR" ]; then
      rm -f "$LOCK_DIR"
      continue
    fi
    pid=$(cat "$LOCK_DIR/pid" 2>/dev/null || true)
    if [ -n "$pid" ] && ! ps -p "$pid" >/dev/null 2>&1; then
      rm -rf "$LOCK_DIR"
      continue
    fi
    fail "另一个 deploy.sh 正在运行（pid ${pid:-未知}）"
  done
  echo "$$" >"$LOCK_DIR/pid"
  trap 'rm -rf "$LOCK_DIR"' EXIT
}

preflight() {
  log "预检"
  [ -n "$NODE" ] || fail "PATH 里没有 node"
  case "$("$NODE" -v)" in
    v24.*) ;;
    *) fail "需要 Node 24，当前是 $("$NODE" -v)" ;;
  esac
  [ -x "$CADDY" ] || fail "PATH 里没有 caddy"
  command -v cargo >/dev/null 2>&1 || fail "PATH 里没有 cargo"
  command -v curl >/dev/null 2>&1 || fail "PATH 里没有 curl"
  command -v git >/dev/null 2>&1 || fail "PATH 里没有 git"

  if [ "$SUPERVISOR" = systemd ]; then
    command -v ss >/dev/null 2>&1 || fail "PATH 里没有 ss"
    systemctl --user show-environment >/dev/null 2>&1 ||
      fail "当前会话没有 systemd 用户实例，本方案按用户级单元部署"
    if command -v loginctl >/dev/null 2>&1 &&
      ! loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -q 'Linger=yes'; then
      echo "警告：linger 未开启，注销后服务会停止；可执行 sudo loginctl enable-linger $(id -un)"
    fi
  else
    command -v lsof >/dev/null 2>&1 || fail "PATH 里没有 lsof"
    # launchd 的 user/ 域必须可引导；没有图形登录会话时只能装在这个域里。
    launchctl print "$LAUNCHD_DOMAIN" >/dev/null 2>&1 ||
      fail "launchd 用户域 $LAUNCHD_DOMAIN 不可用，无法安装代理"
  fi
  local free_mb
  free_mb=$(df -Pm "$ROOT" | awk 'NR==2{print $4}')
  if [ "${free_mb:-0}" -lt 2048 ]; then
    echo "警告：构建盘可用空间 ${free_mb}MB，低于 2GB，构建可能失败"
  fi
  echo "system=$(uname -s) supervisor=$SUPERVISOR node=$NODE caddy=$CADDY"
  echo "root=$ROOT rev=${REV:-current}"
  echo "ursi_home=$URSI_HOME entry=$ENTRY_ADDR backend=$BACKEND_HOST"
}

# 仅在显式指定 --rev 时切换提交；缺省直接部署当前目录，仅确保子模块已初始化。
checkout_rev() {
  if [ -n "$REV" ]; then
    log "检出 $REV"
    git -C "$ROOT" checkout --detach --quiet "$REV"
    git -C "$ROOT" submodule update --init --quiet
    echo "HEAD=$(git -C "$ROOT" rev-parse --short HEAD)"
  elif [ -f "$ROOT/.gitmodules" ] && [ ! -e "$ROOT/vendor/dev-demand/package.json" ]; then
    git -C "$ROOT" submodule update --init --quiet
  fi
}

stop_services() {
  log "停止服务"
  local name
  if is_systemd; then
    local units=()
    mapfile -t units < <(systemd_units)
    systemctl --user stop "${units[@]}" 2>/dev/null || true
  else
    for name in "${SERVICES[@]}"; do
      launchctl bootout "$LAUNCHD_DOMAIN/$(service_id "$name")" 2>/dev/null || true
    done
  fi
}

start_services() {
  local name
  if is_systemd; then
    systemctl --user daemon-reload
    for name in "${SERVICES[@]}"; do
      systemctl --user enable --now "$(service_id "$name")"
    done
  else
    for name in "${SERVICES[@]}"; do
      launchctl bootstrap "$LAUNCHD_DOMAIN" "$(service_path "$name")" ||
        fail "bootstrap $(service_id "$name") 失败，用 launchctl print 查看原因"
    done
  fi
}

build_ursi_flow() {
  if [ ! -d "$ROOT/extensions/ursi-flow/node_modules" ] ||
    [ "$ROOT/extensions/ursi-flow/package-lock.json" -nt "$ROOT/extensions/ursi-flow/node_modules/.package-lock.json" ]; then
    (cd "$ROOT/extensions/ursi-flow" && npm ci)
  fi
  (cd "$ROOT/extensions/ursi-flow" && npm run build)
}

build_shell_web() {
  # shell-web 直接 import 各模块入口；sandbox-web 的样式 exports 指向 dist，先构一次。
  (cd "$ROOT/extensions/ursi-sandbox/web" && npm run build:css)
  npm --prefix "$ROOT" run build:shell-web
}

run_parallel_builds() {
  local log_dir pids=() names=() logs=() rc=0 i
  log_dir=$(mktemp -d)
  while [ $# -ge 2 ]; do
    local name="$1" cmd="$2" logfile
    shift 2
    logfile="$log_dir/$name.log"
    bash -c "$cmd" >"$logfile" 2>&1 &
    pids+=("$!")
    names+=("$name")
    logs+=("$logfile")
  done
  for i in "${!pids[@]}"; do
    if wait "${pids[$i]}"; then
      cat "${logs[$i]}"
    else
      rc=$?
      echo "并行构建失败：${names[$i]}" >&2
      cat "${logs[$i]}" >&2
      break
    fi
  done
  if [ "$rc" -ne 0 ]; then
    for i in "${!pids[@]}"; do kill "${pids[$i]}" 2>/dev/null || true; done
    wait 2>/dev/null || true
    rm -rf "$log_dir"
    return "$rc"
  fi
  rm -rf "$log_dir"
}

build() {
  log "构建"
  # 没装过，或锁文件比已装的新，都要重装。-nt 在目标不存在时为假，所以先判目录。
  if [ ! -d "$ROOT/node_modules" ] ||
    [ "$ROOT/package-lock.json" -nt "$ROOT/node_modules/.package-lock.json" ]; then
    (cd "$ROOT" && npm ci)
  fi
  export ROOT
  export BROWSERSLIST_IGNORE_OLD_DATA=1
  export -f build_shell_web build_ursi_flow
  run_parallel_builds \
    shell-web  "build_shell_web" \
    pi-web     "npm --prefix \"\$ROOT\" run build:pi-web" \
    agy-web    "npm --prefix \"\$ROOT\" run build -w @ursi/agy-web" \
    pane-web   "npm --prefix \"\$ROOT\" run build -w @ursi/pane-web" \
    kb-web     "npm --prefix \"\$ROOT\" run build -w @ursi/kb-web" \
    router-web "npm --prefix \"\$ROOT\" run build -w @ursi/router-web" \
    draw-web   "npm --prefix \"\$ROOT\" run build -w @ursi/draw-web" \
    ursi-flow  "build_ursi_flow"
  # fs-web 依赖的原生模块，产物不入库，必须在发布树里构建。
  npm --prefix "$ROOT/packages/resource-engine" run build:native
  cargo build --release --manifest-path "$ROOT/apps/todo-web/Cargo.toml"
  cargo build --release --manifest-path "$ROOT/deprecated/tmux-web/Cargo.toml"
  cargo build --release --manifest-path "$ROOT/extensions/review-web/Cargo.toml"
  cargo build --release --manifest-path "$ROOT/apps/kb-web/Cargo.toml"
}

# 一次性状态迁移：旧的两个状态目录并进 pi-web，已在目标位置的不覆盖。
migrate_state() {
  local target="$URSI_HOME/pi-web"
  mkdir -p "$target/sessions"
  if [ -f "$URSI_HOME/pi-manager/homes.json" ] && [ ! -f "$target/homes.json" ]; then
    cp "$URSI_HOME/pi-manager/homes.json" "$target/homes.json"
    log "迁移 homes.json"
  fi
  if [ -f "$URSI_HOME/pi-sessions/prefs.json" ] && [ ! -f "$target/sessions/prefs.json" ]; then
    cp "$URSI_HOME/pi-sessions/prefs.json" "$target/sessions/prefs.json"
    log "迁移 sessions/prefs.json"
  fi
}

# Agent 调用知识库的入口，都软链到发布树，回滚后也与当前树一致：
# ~/.local/bin/kb 是命令行，~/.local/bin/kb-mcp 是 MCP server，~/.agents/skills/kb 是教 Agent 怎么用它的 skill。
install_cli() {
  local bin_dir="${HOME}/.local/bin" link="${HOME}/.local/bin/kb" mcp_link="${HOME}/.local/bin/kb-mcp"
  mkdir -p "$bin_dir"
  ln -sfn "$ROOT/apps/kb-web/target/release/kb" "$link"
  ln -sfn "$ROOT/apps/kb-web/target/release/kb-mcp" "$mcp_link"
  log "CLI"
  echo "$link -> $ROOT/apps/kb-web/target/release/kb"
  echo "$mcp_link -> $ROOT/apps/kb-web/target/release/kb-mcp"

  local skill_dir="${HOME}/.agents/skills"
  mkdir -p "$skill_dir"
  ln -sfn "$ROOT/apps/kb-web/cli/skill/kb" "$skill_dir/kb"
  echo "$skill_dir/kb -> $ROOT/apps/kb-web/cli/skill/kb"
}

render_config() {
  mkdir -p "$SERVICE_DIR" "$(dirname "$ENTRY_CONFIG")"
  mkdir -p "$URSI_HOME"/{todo,ssh,flow,flow-web,fs-web,kb,kb-web,router-web,draw-web,pi-web/sessions}
  # 日志目录只服务 launchd：systemd 侧走 journal。
  if [ "$SUPERVISOR" = launchd ]; then mkdir -p "$URSI_HOME/logs"; fi
  migrate_state
  render "$ROOT/deploy/Caddyfile.tmpl" "$ENTRY_CONFIG"
  "$CADDY" validate --config "$ENTRY_CONFIG" --adapter caddyfile >/dev/null
  install_cli
  local name
  for name in "${SERVICES[@]}"; do
    render "$(service_template "$name")" "$(service_path "$name")"
  done
}

wait_http() {
  local url="$1"
  for _ in $(seq 1 30); do
    # 冒烟只打回环地址，不吃 ALL_PROXY 之类的代理设置；轮询期间忽略瞬时连接失败日志。
    if curl -fs --noproxy '*' -o /dev/null "$url"; then return 0; fi
    sleep 1
  done
  fail "冒烟超时：$url"
}

listening_addrs() {
  local port="$1"
  if is_systemd; then
    ss -ltnH "sport = :$port" | awk '{print $4}'
  else
    lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $9}'
  fi
}

smoke() {
  log "冒烟"
  local base="http://127.0.0.1:${ENTRY_ADDR##*:}"
  wait_http "$base/"
  local path
  for path in \
    /api/health \
    /api/tmux-web/health \
    /api/flow-web/flows \
    /api/pi/api/health \
    /api/agy/api/health \
    /api/review/health \
    /api/kb-web/health \
    /api/router-web/health \
    /api/draw-web/health \
    /api/fs-web/workspaces; do
    wait_http "$base$path"
    echo "ok $path"
  done

  local port addr
  for port in "${BACKEND_PORTS[@]}"; do
    while read -r addr; do
      [ -n "$addr" ] || continue
      case "$addr" in
        127.0.0.1:*|\[::1\]:*|"$BACKEND_HOST"*) ;;
        *) fail "端口 $port 监听了 $addr，应只绑 $BACKEND_HOST" ;;
      esac
    done < <(listening_addrs "$port")
  done
  echo "后端端口均只绑 $BACKEND_HOST"

  # CLI 与服务读同一份 config.json 与 Git HEAD，冒烟时验一次确认两边看到同一个库。
  local kb_host="$BACKEND_HOST" via_http via_cli
  [ "$kb_host" = "0.0.0.0" ] && kb_host="127.0.0.1"
  via_http=$(curl -fsS --noproxy '*' "http://${kb_host}:${KB_PORT}/api/health" | sed -nE 's/.*"headSha":("[0-9a-f]*"|null).*/\1/p')
  via_cli=$("$HOME/.local/bin/kb" search __smoke__ | sed -n 's/^headSha: //p')
  [ "$(normalize_sha "$via_http")" = "$(normalize_sha "$via_cli")" ] || fail "CLI 与服务看到的基线不一致：http=$via_http cli=$via_cli"
  echo "ok kb CLI 基线一致"

  # 对已配置的 ssh 工作区做轻量 exec 探活，防止本机与远端 ursi-agent 指纹或协议不匹配。
  "$NODE" -e '
    const base = `http://${process.argv[1]}:${process.argv[2]}/api/fs-web`;
    (async () => {
      const wsRes = await fetch(`${base}/workspaces`);
      if (!wsRes.ok) throw new Error(`workspaces HTTP ${wsRes.status}`);
      const list = await wsRes.json();
      for (const ws of list) {
        if (ws.provider !== "ssh") continue;
        const r = await fetch(`${base}/exec`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspaceId: ws.id, command: "true", timeoutMs: 5000 }),
        });
        const body = await r.json().catch(() => ({}));
        if (!r.ok || body.exitCode !== 0) {
          const msg = body.message || `HTTP ${r.status}`;
          if (/指纹|版本|握手|decode error|已过期/.test(msg)) {
            console.error(`ssh 代理校验失败 ${ws.label} (${ws.root}): ${msg}`);
            process.exit(1);
          }
          console.warn(`warn ssh ${ws.label} (${ws.root}) 暂不可达（已跳过）: ${msg}`);
        } else {
          console.log(`ok ssh ${ws.label} (${ws.root})`);
        }
      }
    })().catch((e) => { console.error(e.message || e); process.exit(1); });
  ' "$kb_host" "$FS_PORT" || fail "ssh 工作区探活失败"
}

normalize_sha() {
  # 两侧缺失时写法不同：HTTP 是字面量 null，CLI 是 none。空值与这两个都归一为 null。
  local v="${1//\"/}"
  case "$v" in '' | none) v=null ;; esac
  echo "$v"
}

record_release() {
  mkdir -p "$(dirname "$HISTORY")"
  printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$(git -C "$ROOT" rev-parse --short HEAD)" >>"$HISTORY"
  tail -n 20 "$HISTORY" >"$HISTORY.tmp" && mv "$HISTORY.tmp" "$HISTORY"
}

previous_rev() {
  # 上一条与当前 HEAD 不同的记录。
  local head
  head=$(git -C "$ROOT" rev-parse --short HEAD)
  [ -f "$HISTORY" ] || return 0
  awk -v h="$head" '$2 != h {last=$2} END{print last}' "$HISTORY"
}

status() {
  if is_systemd; then
    local units=()
    mapfile -t units < <(systemd_units)
    systemctl --user list-units --no-pager "${units[@]}"
  else
    local name
    for name in "${SERVICES[@]}"; do
      printf '%s: ' "$(service_id "$name")"
      launchctl print "$LAUNCHD_DOMAIN/$(service_id "$name")" 2>/dev/null |
        awk -F'= ' '/^\tstate = /{gsub(/ /, "", $2); print $2; found=1} END{if (!found) print "未加载"}'
    done
  fi
}

acquire_lock
preflight
checkout_rev
stop_services
# 停服务之后到冒烟通过之前，任一步失败都回到上一版重新发布，不让服务停在半成品上。
# 不能直接写 if ! ( set -e; ... )：bash 会对 ! 条件内的整个子 shell 禁用 set -e。
set +e
(
  set -e
  [ "$NO_BUILD" -eq 1 ] || build
  render_config
  start_services
  smoke
)
deploy_rc=$?
set -e
if [ "$deploy_rc" -ne 0 ]; then
  echo "发布失败，开始回滚" >&2
  prev=$(previous_rev)
  if [ -n "$prev" ]; then
    git -C "$ROOT" checkout --detach --quiet "$prev"
    git -C "$ROOT" submodule update --init --quiet
    build
    render_config
    start_services
    echo "已回滚到 $prev，请检查服务日志；历史版本见 $HISTORY" >&2
    status
    exit 1
  fi
  echo "没有上一版记录，服务保持停止，修复后重跑 deploy.sh" >&2
  exit 1
fi
record_release

log "完成"
echo "版本 $(git -C "$ROOT" rev-parse --short HEAD) 已发布，记录在 $HISTORY"
status
