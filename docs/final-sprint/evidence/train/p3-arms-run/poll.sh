#!/bin/sh
# 用法：poll.sh 秒数 —— 等待后记录一次三臂状态到 watch.log，并检查进程是否存活
cd D:/ustc-danmaku-econ
sleep "${1:-840}"
D=docs/final-sprint/evidence/train/p3-arms-run
{
  echo "=== $(date '+%F %T')"
  for a in econ40 econ80 ctrl; do
    pid=$(D:/ustc-danmaku/.venv/Scripts/python.exe -c "import json;print(json.load(open('tools/train/runs/boss-p3-$a/launch.json'))['pid'])")
    alive=$(tasklist //FI "PID eq $pid" 2>/dev/null | grep -c python)
    echo "$a pid=$pid alive=$alive summary=$( [ -f tools/train/runs/boss-p3-$a/summary.json ] && echo yes || echo no) lastlog: $(tail -n 1 tools/train/runs/boss-p3-$a/train.log | cut -c1-200)"
  done
  D:/ustc-danmaku/.venv/Scripts/python.exe -B $D/watch.py
} >> $D/watch.log 2>&1
grep "pid=" $D/watch.log | tail -n 3 | cut -c1-60; D:/ustc-danmaku/.venv/Scripts/python.exe -B $D/brief.py
