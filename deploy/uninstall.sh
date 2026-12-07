#!/usr/bin/env bash
# ursi-flow 单机部署卸载。默认只移除服务单元与渲染出来的配置，数据与构建产物保留。
# Linux 移除 systemd 用户单元，macOS 移除 launchd 用户代理。
# 用法：deploy/uninstall.sh [--purge-build] [--purge-data --yes]
#   --purge-build       删除构建产物（node_modules、Rust target、各 web dist）
#   --purge-data --yes  删除 ursi home 下的运行数据，保留 flow 包与 backups
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$(uname -s)" = Darwin ]; then
  PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:$PATH"
  export PATH
fi
if [ -f "$HOME/.ursi/deploy/deploy.env" ]; then . "$HOME/.ursi/deploy/deploy.env"; fi

NODE="${NODE:-$(command -v node || true)}"
[ -n "$NODE" ] || { echo "PATH 里没有 node，无法读取 deploy/services.json" >&2; exit 1; }
RENDER_SCRIPT="$ROOT/deploy/render.mjs"
URSI_HOME="${URSI_HOME:-$HOME/.ursi}"

SERVICES=()
DATA_DIRS=()
while IFS= read -r line; do [ -n "$line" ] && SERVICES+=("$line"); done < <("$NODE" "$RENDER_SCRIPT" meta services)
while IFS= read -r line; do [ -n "$line" ] && DATA_DIRS+=("$URSI_HOME/$line"); done < <("$NODE" "$RENDER_SCRIPT" meta data-dirs)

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

service_id() {
  case "$SUPERVISOR" in
    systemd) echo "ursi-$1.service" ;;
    launchd) echo "com.ursi.$1" ;;
  esac
}

service_file() {
  local id
  id=$(service_id "$1")
  case "$SUPERVISOR" in
    systemd) echo "$SERVICE_DIR/$id" ;;
    launchd) echo "$SERVICE_DIR/$id.plist" ;;
  esac
}

PURGE_BUILD=0
PURGE_DATA=0
YES=0
for arg in "$@"; do
  case "$arg" in
    --purge-build) PURGE_BUILD=1 ;;
    --purge-data) PURGE_DATA=1 ;;
    --yes) YES=1 ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

log() { printf '\n== %s\n' "$*"; }

if [ "$PURGE_DATA" -eq 1 ] && [ "$YES" -ne 1 ]; then
  echo "删除运行数据需要同时加 --yes" >&2
  exit 2
fi

log "停止并移除服务单元"
names=()
for name in "${SERVICES[@]}"; do names+=("$(service_id "$name")"); done
case "$SUPERVISOR" in
  systemd)
    systemctl --user stop "${names[@]}" 2>/dev/null || true
    systemctl --user disable "${names[@]}" 2>/dev/null || true
    ;;
  launchd)
    for name in "${names[@]}"; do
      launchctl bootout "$LAUNCHD_DOMAIN/$name" 2>/dev/null || true
    done
    ;;
esac
for name in "${SERVICES[@]}"; do rm -f "$(service_file "$name")"; done
if [ "$SUPERVISOR" = systemd ]; then systemctl --user daemon-reload; fi

log "删除渲染出来的配置"
rm -rf "$URSI_HOME/deploy"
rm -f "$HOME/.local/bin/kb" "$HOME/.local/bin/kb-mcp" "$HOME/.agents/skills/kb"

if [ "$PURGE_BUILD" -eq 1 ]; then
  log "删除构建产物"
  while IFS= read -r -d '' dir; do rm -rf "$dir"; done < <(
    find "$ROOT" -maxdepth 5 -type d -name node_modules -prune -print0
  )
  while IFS= read -r rel; do
    [ -n "$rel" ] && rm -rf "$ROOT/$rel"
  done < <("$NODE" "$RENDER_SCRIPT" meta purge-paths)
  rm -rf "$ROOT/extensions/ursi-flow/dist" "$ROOT/apps/shell-web/dist"
else
  log "构建产物保留（删除加 --purge-build）"
fi

if [ "$PURGE_DATA" -eq 1 ]; then
  log "删除运行数据"
  echo "将删除："
  for dir in "${DATA_DIRS[@]}"; do
    if [ -e "$dir" ]; then echo "  $dir"; fi
  done
  for dir in "${DATA_DIRS[@]}"; do rm -rf "$dir"; done
  echo "已保留："
  if [ -e "$URSI_HOME/flow" ]; then echo "  $URSI_HOME/flow（Flow 包）"; fi
  if [ -e "$URSI_HOME/backups" ]; then echo "  $URSI_HOME/backups（备份）"; fi
else
  log "运行数据保留（删除加 --purge-data --yes）"
  for dir in "${DATA_DIRS[@]}"; do
    if [ -e "$dir" ]; then du -sh "$dir" 2>/dev/null || true; fi
  done
fi

log "完成"
echo "仓库目录 $ROOT 保留，如不再需要可自行删除。"
