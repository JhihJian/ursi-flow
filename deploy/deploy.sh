#!/usr/bin/env bash
# ursi-flow 单机发布：构建、渲染配置、安装服务单元、重启、冒烟。
# 用法：deploy/deploy.sh [--rev <提交或分支>] [--no-build]
#   --rev <rev>  可选，检出指定提交或分支后再发布；缺省直接发布当前目录
#   --no-build   跳过构建，只重渲染配置并重启（改配置时用）
# Linux 用 systemd 用户单元，macOS 用 launchd 用户代理。
# 参数：复制 deploy/deploy.env.example 为 ~/.ursi/deploy/deploy.env 后按需修改。
# 服务清单与路由定义：deploy/services.json。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# macOS 非交互 SSH 的 PATH 不含 Homebrew，构建期需要 node/npm/cargo；
# node@24 是 keg-only，必须排在 /opt/homebrew/bin 里的 node@22 前面。
if [ "$(uname -s)" = Darwin ]; then
  PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
  export PATH
fi

# 本机覆盖放树外：发布树是 git 检出，树内的 deploy.env 不跟它走。
if [ -f "$HOME/.ursi/deploy/deploy.env" ]; then
  set -a
  . "$HOME/.ursi/deploy/deploy.env"
  set +a
fi

NODE="${NODE:-$(command -v node || true)}"
CADDY="${CADDY:-$(command -v caddy || true)}"
URSI_HOME="${URSI_HOME:-$HOME/.ursi}"
ENTRY_ADDR="${ENTRY_ADDR:-:8095}"
BACKEND_HOST="${BACKEND_HOST:-127.0.0.1}"
# launchd 单元里的 PATH：后台代理不继承登录 shell 的环境。
SERVICE_PATH="${SERVICE_PATH:-/opt/homebrew/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
export ROOT NODE CADDY URSI_HOME ENTRY_ADDR BACKEND_HOST SERVICE_PATH

ENTRY_CONFIG="$URSI_HOME/deploy/Caddyfile"
HISTORY="$URSI_HOME/deploy/releases.log"
export ENTRY_CONFIG

RENDER_SCRIPT="$ROOT/deploy/render.mjs"
SERVICES=()
BACKEND_PORTS=()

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
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

case "$(uname -s)" in
  Linux)
    SUPERVISOR=systemd
    SERVICE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    ;;
  Darwin)
    SUPERVISOR=launchd
    SERVICE_DIR="$HOME/Library/LaunchAgents"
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

service_id() { is_systemd && echo "ursi-$1.service" || echo "com.ursi.$1"; }
service_file() { is_systemd && service_id "$1" || echo "$(service_id "$1").plist"; }
service_path() { echo "$SERVICE_DIR/$(service_file "$1")"; }
systemd_units() {
  local name
  for name in "${SERVICES[@]}"; do service_id "$name"; done
}

load_manifest() {
  local line
  SERVICES=()
  BACKEND_PORTS=()
  while IFS= read -r line; do [ -n "$line" ] && SERVICES+=("$line"); done < <("$NODE" "$RENDER_SCRIPT" meta services)
  while IFS= read -r line; do [ -n "$line" ] && BACKEND_PORTS+=("$line"); done < <("$NODE" "$RENDER_SCRIPT" meta ports)
}

# 发布锁：两个 deploy.sh 同时跑会互相清空 node_modules。
# flock 是 util-linux 的，macOS 没有，用 mkdir 的原子性做互斥，残锁靠 pid 探活清理。
LOCK_DIR=""
acquire_lock() {
  LOCK_DIR="$URSI_HOME/deploy/.lock"
  mkdir -p "$(dirname "$LOCK_DIR")"
  local pid
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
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
    launchctl print "$LAUNCHD_DOMAIN" >/dev/null 2>&1 ||
      fail "launchd 用户域 $LAUNCHD_DOMAIN 不可用，无法安装代理"
  fi

  "$NODE" "$RENDER_SCRIPT" validate || fail "deploy/services.json 校验失败"

  local free_mb
  free_mb=$(df -Pm "$ROOT" | awk 'NR==2{print $4}')
  if [ "${free_mb:-0}" -lt 2048 ]; then
    echo "警告：构建盘可用空间 ${free_mb}MB，低于 2GB，构建可能失败"
  fi
  echo "system=$(uname -s) supervisor=$SUPERVISOR node=$NODE caddy=$CADDY"
  echo "root=$ROOT rev=${REV:-current}"
  echo "ursi_home=$URSI_HOME entry=$ENTRY_ADDR backend=$BACKEND_HOST"
}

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
  if [ ! -d "$ROOT/node_modules" ] ||
    [ "$ROOT/package-lock.json" -nt "$ROOT/node_modules/.package-lock.json" ]; then
    (cd "$ROOT" && npm ci)
  fi
  export ROOT
  export BROWSERSLIST_IGNORE_OLD_DATA=1
  export -f build_shell_web build_ursi_flow

  local build_args=(
    shell-web "build_shell_web"
    ursi-flow "build_ursi_flow"
  )
  local svc ws
  while IFS=$'\t' read -r svc ws; do
    [ -n "$svc" ] || continue
    build_args+=("$svc" "npm --prefix \"\$ROOT\" run build -w $ws")
  done < <("$NODE" "$RENDER_SCRIPT" meta npm-builds)
  run_parallel_builds "${build_args[@]}"

  local native_dir cargo_manifest
  while IFS= read -r native_dir; do
    [ -n "$native_dir" ] || continue
    npm --prefix "$ROOT/$native_dir" run build:native
  done < <("$NODE" "$RENDER_SCRIPT" meta native-builds)

  while IFS= read -r cargo_manifest; do
    [ -n "$cargo_manifest" ] || continue
    cargo build --release --manifest-path "$ROOT/$cargo_manifest"
  done < <("$NODE" "$RENDER_SCRIPT" meta cargo-builds)
}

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
  local dir
  while IFS= read -r dir; do
    [ -n "$dir" ] && mkdir -p "$URSI_HOME/$dir"
  done < <("$NODE" "$RENDER_SCRIPT" meta data-dirs)
  if [ "$SUPERVISOR" = launchd ]; then mkdir -p "$URSI_HOME/logs"; fi

  "$NODE" "$RENDER_SCRIPT" render "$SUPERVISOR" "$SERVICE_DIR" "$ENTRY_CONFIG"
  "$CADDY" validate --config "$ENTRY_CONFIG" --adapter caddyfile >/dev/null
  install_cli
}

wait_http() {
  local url="$1"
  for _ in $(seq 1 30); do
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
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    wait_http "$base$path"
    echo "ok $path"
  done < <("$NODE" "$RENDER_SCRIPT" meta healths)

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

  local kb_host="$BACKEND_HOST" kb_port fs_port via_http via_cli
  [ "$kb_host" = "0.0.0.0" ] && kb_host="127.0.0.1"
  kb_port=$("$NODE" "$RENDER_SCRIPT" meta port kb-web)
  fs_port=$("$NODE" "$RENDER_SCRIPT" meta port fs-web)
  via_http=$(curl -fsS --noproxy '*' "http://${kb_host}:${kb_port}/api/health" | sed -nE 's/.*"headSha":("[0-9a-f]*"|null).*/\1/p')
  via_cli=$("$HOME/.local/bin/kb" search __smoke__ | sed -n 's/^headSha: //p')
  [ "$(normalize_sha "$via_http")" = "$(normalize_sha "$via_cli")" ] || fail "CLI 与服务看到的基线不一致：http=$via_http cli=$via_cli"
  echo "ok kb CLI 基线一致"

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
  ' "$kb_host" "$fs_port" || fail "ssh 工作区探活失败"
}

normalize_sha() {
  local v="${1//\"/}"
  case "$v" in '' | none) v=null ;; esac
  echo "$v"
}

record_release() {
  mkdir -p "$(dirname "$HISTORY")"
  printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$(git -C "$ROOT" rev-parse --short HEAD)" >>"$HISTORY"
  tail -n 20 "$HISTORY" >"$HISTORY.tmp" && mv "$HISTORY.tmp" "$HISTORY"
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
load_manifest
stop_services
[ "$NO_BUILD" -eq 1 ] || build
render_config
start_services
smoke
record_release

log "完成"
echo "版本 $(git -C "$ROOT" rev-parse --short HEAD) 已发布，记录在 $HISTORY"
status
