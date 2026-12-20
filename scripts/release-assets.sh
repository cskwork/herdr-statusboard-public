#!/bin/bash
# 릴리스 첨부 파일을 만든다: macOS 실행 파일(tar.gz), Windows 실행 파일(zip), SHA256SUMS.
#   scripts/release-assets.sh [출력 폴더]     기본 출력 폴더: /tmp/sb-release-assets
# macOS에서 실행한다. Windows용은 cargo-xwin으로 교차 빌드한다(MSVC 대상, 처음 한 번 CRT·SDK를 내려받는다).
#   준비: rustup target add x86_64-pc-windows-msvc && cargo install --locked cargo-xwin
#         링커 lld-link가 필요하다(Homebrew: brew install lld).
# 빌드 결과는 target(링크된 빌드 폴더)에 두고, 첨부 파일만 출력 폴더로 복사한다.
set -euo pipefail

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-/tmp/sb-release-assets}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
WIN_TARGET="x86_64-pc-windows-msvc"

die() { printf '[release-assets] 오류: %s\n' "$*" >&2; exit 1; }

[ "$(uname)" = Darwin ] || die "macOS에서 실행하세요."
command -v cargo >/dev/null 2>&1 || die "필요한 도구가 없습니다: cargo"
command -v cargo-xwin >/dev/null 2>&1 || die "필요한 도구가 없습니다: cargo-xwin (cargo install --locked cargo-xwin)"
rustup target list --installed | grep -qx "$WIN_TARGET" || die "Rust 대상이 없습니다: rustup target add $WIN_TARGET"

VERSION="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$ROOT/Cargo.toml" | head -1)"
[ -n "$VERSION" ] || die "Cargo.toml에서 버전을 읽지 못했습니다."
case "$(uname -m)" in arm64) MAC_ARCH=arm64 ;; *) MAC_ARCH="$(uname -m)" ;; esac

if [ -f "$ROOT/.sync-public" ]; then
  echo "참고: 비공개 저장소에서 만듭니다. 실행 파일에 공개하지 않는 예시 설정까지 들어가므로 공개 릴리스 첨부 파일은 공개 저장소 체크아웃에서 만드세요." >&2
fi

cd "$ROOT"
cargo build --release --locked
cargo xwin build --release --locked --target "$WIN_TARGET"

MAC_BIN="$ROOT/target/release/herdr-statusboard"
WIN_BIN="$ROOT/target/$WIN_TARGET/release/herdr-statusboard.exe"
[ "$("$MAC_BIN" version)" = "herdr-statusboard $VERSION" ] || die "macOS 실행 파일 버전이 $VERSION이 아닙니다."
[ -f "$WIN_BIN" ] || die "Windows 실행 파일이 없습니다: $WIN_BIN"

MAC_NAME="herdr-statusboard-v$VERSION-macos-$MAC_ARCH"
WIN_NAME="herdr-statusboard-v$VERSION-windows-x64"
mkdir -p "$OUT"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/sb-release.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/$MAC_NAME"
cp "$MAC_BIN" "$ROOT/README.md" "$ROOT/LICENSE" "$STAGE/$MAC_NAME/"
tar -C "$STAGE" -czf "$OUT/$MAC_NAME.tar.gz" "$MAC_NAME"

mkdir -p "$STAGE/$WIN_NAME/examples"
cp "$WIN_BIN" "$ROOT/install.ps1" "$ROOT/README.md" "$ROOT/LICENSE" "$STAGE/$WIN_NAME/"
for mod in statusboard-agents agent-board statusboard; do
  mkdir -p "$STAGE/$WIN_NAME/mods/$mod"
  cp "$ROOT/mods/$mod/mod.json" "$ROOT/mods/$mod/main.js" "$STAGE/$WIN_NAME/mods/$mod/"
  for icon in "$ROOT/mods/$mod"/*.svg; do
    [ -f "$icon" ] && cp "$icon" "$STAGE/$WIN_NAME/mods/$mod/"
  done
done
cp "$ROOT/examples/windows.conf" "$STAGE/$WIN_NAME/examples/"
rm -f "$OUT/$WIN_NAME.zip"
(cd "$STAGE" && zip -qrX "$OUT/$WIN_NAME.zip" "$WIN_NAME")

(cd "$OUT" && shasum -a 256 "$MAC_NAME.tar.gz" "$WIN_NAME.zip" >SHA256SUMS)
echo "만들었습니다: $OUT"
cat "$OUT/SHA256SUMS"
