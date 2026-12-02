#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT_DIR="$ROOT/native"
mkdir -p "$OUT_DIR"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    NAPI_TAG="linux-x64-gnu"
    AGENT_TAG="linux-x64"
    ;;
  Linux-aarch64)
    NAPI_TAG="linux-arm64-gnu"
    AGENT_TAG="linux-arm64"
    ;;
  Darwin-arm64)
    NAPI_TAG="darwin-arm64"
    AGENT_TAG="darwin-arm64"
    ;;
  Darwin-x86_64)
    NAPI_TAG="darwin-x64"
    AGENT_TAG="darwin-x64"
    ;;
  *)
    echo "Unsupported host: $(uname -s)-$(uname -m)" >&2
    exit 1
    ;;
esac

cd "$ROOT"
cargo build -p ursi-resource-napi -p ursi-agent --release

if [ -f "target/release/libursi_resource_napi.so" ]; then
  rm -f "$OUT_DIR/ursi-resource.$NAPI_TAG.node"
  cp "target/release/libursi_resource_napi.so" "$OUT_DIR/ursi-resource.$NAPI_TAG.node"
elif [ -f "target/release/libursi_resource_napi.dylib" ]; then
  rm -f "$OUT_DIR/ursi-resource.$NAPI_TAG.node"
  cp "target/release/libursi_resource_napi.dylib" "$OUT_DIR/ursi-resource.$NAPI_TAG.node"
else
  echo "Missing libursi_resource_napi shared library" >&2
  exit 1
fi

rm -f "$OUT_DIR/ursi-agent.$AGENT_TAG"
cp "target/release/ursi-agent" "$OUT_DIR/ursi-agent.$AGENT_TAG"

if [ "$(uname -s)" = "Darwin" ] && command -v codesign >/dev/null 2>&1; then
  codesign -f -s - "$OUT_DIR/ursi-resource.$NAPI_TAG.node" "$OUT_DIR/ursi-agent.$AGENT_TAG"
fi

# Cross-compile static musl agents when targets are installed (optional, best-effort).
if command -v rustup >/dev/null 2>&1; then
  INSTALLED=$(rustup target list --installed)
  if echo "$INSTALLED" | grep -q '^x86_64-unknown-linux-musl$'; then
    cargo build -p ursi-agent --release --target x86_64-unknown-linux-musl && \
      cp "target/x86_64-unknown-linux-musl/release/ursi-agent" "$OUT_DIR/ursi-agent.linux-x64" || true
  fi
  if echo "$INSTALLED" | grep -q '^aarch64-unknown-linux-musl$' && command -v aarch64-linux-musl-gcc >/dev/null 2>&1; then
    CC_aarch64_unknown_linux_musl=aarch64-linux-musl-gcc cargo build -p ursi-agent --release --target aarch64-unknown-linux-musl && \
      cp "target/aarch64-unknown-linux-musl/release/ursi-agent" "$OUT_DIR/ursi-agent.linux-arm64" || true
  fi
fi

VERSION=$(awk -F'"' '/^version =/{print $2; exit}' "$ROOT/Cargo.toml")
FINGERPRINT=$("$OUT_DIR/ursi-agent.$AGENT_TAG" --version 2>/dev/null | awk '{print $2}' || true)
MATCH_TOKEN="${FINGERPRINT:-${VERSION}+}"

# Fetch prebuilt cross-platform agents on demand (best-effort, does not fail offline builds).
if [ "${URSI_AGENT_AUTO_DOWNLOAD:-1}" != "0" ] && command -v curl >/dev/null 2>&1; then
  BASE_URL="${URSI_AGENT_RELEASE_BASE_URL:-https://github.com/JhihJian/ursi-flow/releases/download/ursi-agent-v$VERSION}"
  BASE_URL="${BASE_URL%/}"
  for tag in linux-x64 linux-arm64 darwin-arm64 darwin-x64; do
    if [ "$tag" = "$AGENT_TAG" ]; then
      continue
    fi
    dest="$OUT_DIR/ursi-agent.$tag"
    if [ ! -f "$dest" ] || ! grep -qaF "$MATCH_TOKEN" "$dest" 2>/dev/null; then
      tmp="$OUT_DIR/.ursi-agent.$tag.tmp.$$"
      if curl -fsSL --connect-timeout 10 --max-time 60 -o "$tmp" "$BASE_URL/ursi-agent.$tag" 2>/dev/null; then
        chmod +x "$tmp"
        mv -f "$tmp" "$dest"
        echo "Downloaded $dest"
      else
        rm -f "$tmp"
        echo "Note: prebuilt ursi-agent.$tag not available at $BASE_URL (skipped)"
      fi
    fi
  done
fi

for tag in linux-x64 linux-arm64 darwin-arm64 darwin-x64; do
  if [ "$tag" = "$AGENT_TAG" ]; then
    continue
  fi
  dest="$OUT_DIR/ursi-agent.$tag"
  if [ ! -f "$dest" ] || ! grep -qaF "$MATCH_TOKEN" "$dest" 2>/dev/null; then
    echo "WARNING: $dest is missing or stale (expected $MATCH_TOKEN); SSH to $tag devices will fail until updated" >&2
  fi
done

echo "Built native artifacts in $OUT_DIR"
