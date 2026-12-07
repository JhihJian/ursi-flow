#!/usr/bin/env bash
# 把 review-catalog 编译成 Node 原生模块，放到 pi-web 能 require 的地方。
#
# 用法：apps/review-web/scripts/build-napi.sh
# 产物：apps/pi-web/server/native/review-catalog.linux-x64-gnu.node（不进 git）
#
# 平台后缀按 uname 选，当前只有 linux-x64-gnu。macOS 要另编一份。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REVIEW_WEB="$(cd "$HERE/.." && pwd)"
PI_WEB_SERVER="$(cd "$REVIEW_WEB/../../deprecated/pi-web/server" && pwd)"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) TARGET="linux-x64-gnu" ;;
  Darwin-arm64) TARGET="darwin-arm64" ;;
  *) echo "不支持的平台：$(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

cd "$REVIEW_WEB"
cargo build -p review-catalog-napi --release
OUT="$PI_WEB_SERVER/native/review-catalog.$TARGET.node"
mkdir -p "$(dirname "$OUT")"
cp "target/release/libreview_catalog_napi.${TARGET#linux-}" "$OUT" 2>/dev/null \
  || cp target/release/libreview_catalog_napi.so "$OUT" \
  || cp target/release/libreview_catalog_napi.dylib "$OUT"
echo "已写入 $OUT"
