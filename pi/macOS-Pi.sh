#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="$HOME/.pi/agent/extensions"

mkdir -p "$TARGET_DIR"
cp "$SCRIPT_DIR/extensions/"*.ts "$TARGET_DIR/"
echo "Pi extensions copied to $TARGET_DIR"
