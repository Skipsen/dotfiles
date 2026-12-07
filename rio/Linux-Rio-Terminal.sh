#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="$HOME/.config/rio"

mkdir -p "$TARGET_DIR"
cp "$SCRIPT_DIR/config.toml" "$TARGET_DIR/config.toml"
echo "Rio config copied to $TARGET_DIR/config.toml"
