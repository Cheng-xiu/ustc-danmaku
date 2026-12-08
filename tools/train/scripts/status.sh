#!/usr/bin/env bash
# 查看训练状态（只读）。用法：bash tools/train/scripts/status.sh [运行目录] [--evals N]
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
PY="$ROOT/.venv/Scripts/python.exe"
[ -x "$PY" ] || PY=python3
exec "$PY" "$ROOT/tools/train/scripts/status.py" "$@"
