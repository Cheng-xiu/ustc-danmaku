#!/usr/bin/env bash
# 停止后台训练：按 launch.json 里的 pid 结束整个进程树（venv 的 python.exe 是启动器，真正的解释器是它的子进程）。
# 用法：bash tools/train/scripts/stop.sh [运行目录，默认 tools/train/runs/student-s1]
# 已导出的 models/*.udnn 与 ckpt/ckpt_XXXXX.pt 不受影响；之后可用 launch.py CFG --resume 从 ckpt/last.pt 续训。
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
DIR="${1:-tools/train/runs/student-s1}"
case "$DIR" in /*|?:*) ;; *) DIR="$ROOT/$DIR" ;; esac
PID=$(sed -n 's/.*"pid": *\([0-9]*\).*/\1/p' "$DIR/launch.json" | head -1)
if [ -z "$PID" ]; then echo "找不到 $DIR/launch.json 里的 pid"; exit 1; fi
echo "结束进程树 pid=$PID"
if command -v taskkill.exe >/dev/null 2>&1; then
  MSYS_NO_PATHCONV=1 taskkill.exe /PID "$PID" /T /F
else
  kill -- "-$PID" 2>/dev/null || kill "$PID"
fi
