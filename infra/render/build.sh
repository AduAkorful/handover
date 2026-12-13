#!/usr/bin/env bash
# Render's build step: installs the packages and the Fiber node, checked against the checksum
# GitHub lists for that release.
set -euo pipefail
cd "$(dirname "$0")/../.."

VERSION=v0.10.1
FILE="fnn_${VERSION}-x86_64-linux-portable.tar.gz"
SHA256=a60206ba5f7056ba939cb889c9468f9892f9279c4e735ff3cdd555a692586bd7
BIN=infra/render/bin

npm ci
rm -rf "$BIN" && mkdir -p "$BIN"
tar="${FNN_TAR:-$BIN/fnn.tar.gz}" # FNN_TAR: a copy you already have
[[ -f "$tar" ]] || curl -fsSL --retry 3 -o "$tar" "https://github.com/nervosnetwork/fiber/releases/download/$VERSION/$FILE"
echo "$SHA256  $tar" | sha256sum -c -
tar xzf "$tar" -C "$BIN" fnn config/testnet/config.yml
rm -f "$BIN/fnn.tar.gz"
"$BIN/fnn" --version
