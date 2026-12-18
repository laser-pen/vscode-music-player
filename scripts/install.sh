#!/usr/bin/env bash
# Cross-platform wrapper that delegates to scripts/install.mjs (supports macOS,
# Windows, WSL, and Linux).
#
#   ./scripts/install.sh            compile, package, install to VS Code
#   ./scripts/install.sh --package  compile and package VSIX only
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/install.mjs "$@"
