#!/bin/sh
# Builds baresip (BSD-3-Clause) with the Linphone fixes from third_party/baresip-patches.
# Usage: scripts/build-baresip.sh [install-prefix]     (default: ./.baresip)
set -eu

VERSION=4.12.0
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PREFIX=${1:-$ROOT/.baresip}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

cd "$WORK"
for name in re baresip; do
  curl -fsSL "https://github.com/baresip/$name/archive/refs/tags/v$VERSION.tar.gz" | tar xz
done
for p in "$ROOT"/third_party/baresip-patches/libre-*.patch; do patch -p1 -d "re-$VERSION" < "$p"; done
for p in "$ROOT"/third_party/baresip-patches/baresip-*.patch; do patch -p1 -d "baresip-$VERSION" < "$p"; done

build() {
  src=$1
  shift
  cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_LIBDIR=lib \
    -DCMAKE_INSTALL_PREFIX="$PREFIX" -DCMAKE_INSTALL_RPATH="$PREFIX/lib" "$@"
  cmake --build "$src/build" -j"$(nproc)"
  cmake --install "$src/build"
}
build "re-$VERSION"
build "baresip-$VERSION" -DCMAKE_PREFIX_PATH="$PREFIX" \
  -DMODULES="account;aufile;auresamp;ctrl_tcp;g711;ice;menu;opus;srtp;stun"
echo "Installed $PREFIX/bin/baresip"
