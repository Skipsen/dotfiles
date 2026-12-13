#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="$HOME/.config/ghostty"

mkdir -p "$TARGET_DIR"
cp "$SCRIPT_DIR/config.ghostty" "$TARGET_DIR/config.ghostty"
echo "Ghostty config copied to $TARGET_DIR/config.ghostty"
