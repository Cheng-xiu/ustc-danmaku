#!/usr/bin/env bash
# 本机备用服务器（Git Bash）。用法：bash tools/playtest/local-server/start.sh [--port 8080] [--data-dir 目录] [--no-provision]
set -euo pipefail
cd "$(dirname "$0")/../../.."
exec node tools/playtest/local-server/serve.mjs "$@"
