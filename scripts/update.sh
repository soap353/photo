#!/usr/bin/env bash
set -euo pipefail

# Safely updates ONLY the Luma binary on Linux (x86_64 or Raspberry Pi arm64).
# Never touches luma-data/, luma.db, or your photo/video folders.

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) BIN="luma-linux-amd64" ;;
  aarch64|arm64) BIN="luma-linux-arm64" ;;
  *) echo "Unsupported architecture: $ARCH"; exit 1 ;;
esac

TARGET="${1:-./luma}"
URL="https://github.com/soap353/photo/releases/download/latest/${BIN}"

echo "Downloading latest Luma (${BIN})..."
curl -fL "$URL" -o "${TARGET}.new"
chmod +x "${TARGET}.new"
mv "${TARGET}.new" "$TARGET"
echo "Updated ${TARGET} successfully. Your library data was untouched. Restart Luma to apply."
