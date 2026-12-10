#!/usr/bin/env bash
# 留出复评：v7 与 P2 前 3 名候选，3 代理 x t0..t3 x 种子 100001..101024 x 36000 tick，16 线程，逐个顺序运行。
# AI 虚拟玩家对局，不是真人数据。
set -u
cd D:/ustc-danmaku-econ
PY=D:/ustc-danmaku/.venv/Scripts/python.exe
EXE=build/econ-p2-bin/danmaku_eval.exe
OUT=tools/balance/runs/econ-p2-holdout
run() {
  name=$1; params=$2
  echo "=== $name start $(date '+%F %T') params=$params" 
  "$PY" -X utf8 -m tools.balance.longrun --params "$params" --proxies casual skilled nn_b1_07630 \
     --tiers t0 t1 t2 t3 --seeds 1024 --first-seed 100001 --max-ticks 36000 --threads 16 \
     --eval-exe "$EXE" --out "$OUT/$name" > "$OUT/$name.log" 2>&1
  echo "=== $name rc=$? end $(date '+%F %T')"
}
run v7 docs/final-sprint/evidence/balance/v7/patch_v7.json
run c1-g26i10 tools/balance/runs/econ-p2-search/top-1.patch.json
run c2-g26i1 tools/balance/runs/econ-p2-search/top-2.patch.json
run c3-g24i8 tools/balance/runs/econ-p2-search/top-3.patch.json
