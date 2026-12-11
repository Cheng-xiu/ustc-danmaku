#!/usr/bin/env bash
# P3 三臂 NN Boss 留出复评：每次 longrun 一种经济（补丁），多个模型代理；学生 t0..t3；
# 种子 200001..201024（1024 局/格，与训练种子 52、内置评估种子 1000000007、P2 留出 100001.. 均不重叠）；
# max_ticks 36000；16 线程；顺序运行。AI 虚拟玩家对局，不是真人数据。
set -u
cd D:/ustc-danmaku-econ
PY=D:/ustc-danmaku/.venv/Scripts/python.exe
EXE=build/econ-p2-bin/danmaku_eval.exe
OUT=tools/balance/runs/econ-p3-eval
M=docs/final-sprint/evidence/train/p3-arms-run/models
E40="e40=$M/boss-p3-econ40_final_u01526.udnn"      # econ40 最终 = 最佳（同一文件）
E80F="e80f=$M/boss-p3-econ80_final_u01526.udnn"
E80B="e80b=$M/boss-p3-econ80_best_u01160.udnn"
CF="ctrlf=$M/boss-p3-ctrl_final_u01526.udnn"
CB="ctrlb=$M/boss-p3-ctrl_best_u01520.udnn"
run() {
  name=$1; params=$2; shift 2
  echo "=== $name start $(date '+%F %T') params=$params args=$*"
  "$PY" -X utf8 -m tools.balance.longrun --params "$params" "$@" \
     --tiers t0 t1 t2 t3 --seeds 1024 --first-seed 200001 --max-ticks 36000 --threads 16 \
     --eval-exe "$EXE" --out "$OUT/$name" > "$OUT/$name.log" 2>&1
  echo "=== $name rc=$? end $(date '+%F %T')"
}
# α=0（v7 原补丁）：ctrl 与 b1 的训练经济；econ 臂模型的交叉经济
run a0 docs/final-sprint/evidence/balance/v7/patch_v7.json \
  --boss-model "$E40" --boss-model "$E80F" --boss-model "$E80B" --boss-model "$CF" --boss-model "$CB" \
  --proxies nn_b1_07630 e40 e80f e80b ctrlf ctrlb
# α=40/r=150：econ40 的训练经济；ctrl 与 b1 的交叉经济
run a40 "$OUT/patch_a40r150.json" \
  --boss-model "$E40" --boss-model "$CF" --boss-model "$CB" \
  --proxies nn_b1_07630 e40 ctrlf ctrlb
# α=80/r=150：econ80 的训练经济
run a80 "$OUT/patch_a80r150.json" \
  --boss-model "$E80F" --boss-model "$E80B" \
  --proxies e80f e80b
