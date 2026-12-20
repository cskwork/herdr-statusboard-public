#!/bin/bash
# herdr-statusboard 설치: Rust 실행 파일을 빌드하고 PATH에 링크한다.
# 하단 에이전트 관제 패널(mods/statusboard-agents), 에이전트 보드(mods/agent-board), 상황판 창(mods/statusboard)을 Herdr 앱 폴더에 복사한다.
#   ./install.sh                  ~/.local/bin 링크 + Herdr 패널 설치
#   PREFIX=/usr/local ./install.sh
#   ./install.sh --uninstall      링크와 관리 중인 패널을 지운다 (설정 파일은 남긴다)
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${PREFIX:-$HOME/.local}/bin"
LINK="$BIN_DIR/herdr-statusboard"
HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
MODS="statusboard-agents agent-board statusboard"
MARKER_NAME=".herdr-statusboard-managed"
TARGET="$ROOT/target"
BINARY="$TARGET/release/herdr-statusboard"

if [ "${1:-}" = "--uninstall" ]; then
  "$ROOT/snippets/install.sh" --uninstall
  if [ -L "$LINK" ]; then rm "$LINK"; echo "지웠습니다: $LINK"; else echo "링크가 없습니다: $LINK"; fi
  for mod in $MODS; do
    dst="$HERDR_HOME/mods/$mod"
    if [ -d "$dst" ] && [ ! -L "$dst" ] && [ -f "$dst/$MARKER_NAME" ]; then
      rm -rf "$dst"
      echo "지웠습니다: $dst"
    fi
  done
  exit 0
fi

command -v cargo >/dev/null 2>&1 || { echo "필요한 도구가 없습니다: cargo" >&2; exit 1; }

mkdir -p "$BIN_DIR"
if [ -e "$LINK" ] && [ ! -L "$LINK" ]; then
  echo "링크 대신 일반 파일이 있습니다: $LINK (직접 확인 후 지우세요)" >&2
  exit 1
fi
(cd "$ROOT" && CARGO_TARGET_DIR="$TARGET" cargo build --release --locked)

for mod in $MODS; do
  dst="$HERDR_HOME/mods/$mod"
  if [ -d "$ROOT/mods/$mod" ] && { [ -L "$dst" ] || { [ -e "$dst" ] && [ ! -f "$dst/$MARKER_NAME" ]; }; }; then
    echo "관리 대상이 아닌 패널 경로가 이미 있습니다: $dst (직접 확인 후 옮기세요)" >&2
    exit 1
  fi
done

"$ROOT/snippets/install.sh"
ln -sfn "$BINARY" "$LINK"
echo "설치했습니다: $LINK -> $BINARY"

for mod in $MODS; do
  src="$ROOT/mods/$mod"
  dst="$HERDR_HOME/mods/$mod"
  [ -d "$src" ] || continue
  mkdir -p "$dst"
  cp "$src/mod.json" "$dst/mod.json"
  cp "$src/main.js" "$dst/main.js"
  for icon in "$src"/*.svg; do
    [ -f "$icon" ] && cp "$icon" "$dst/"
  done
  : >"$dst/$MARKER_NAME"
  echo "설치했습니다: $dst"
done

case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "주의: ${BIN_DIR}가 PATH에 없습니다." ;; esac
echo "다음: herdr-statusboard init  →  설정 수정  →  herdr-statusboard up"
