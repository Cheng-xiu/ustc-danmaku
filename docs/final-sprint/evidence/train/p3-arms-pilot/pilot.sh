#!/usr/bin/env bash
# P3 三臂试点：launch.py 后台启动 → 训练约 DUR 秒 → 结束进程树。只用于吞吐/出招数测量，不是正式训练。
# 用法：bash build/p3-scratch/pilot.sh DUR TAG:CONFIG:MAX_TICKS[:warm] [TAG:CONFIG:MAX_TICKS ...]
#   同一次调用里的多个规格并行启动（用于三臂并行吞吐）；顺序试点请分多次调用。
set -uo pipefail
cd D:/ustc-danmaku-econ
PY=D:/ustc-danmaku/.venv/Scripts/python.exe
export DMK_TRAIN_PYTHON=$PY
export DANMAKU_ENV_LIB=D:/ustc-danmaku-econ/build/train-env-p3arms/danmaku_env.dll
DUR=$1; shift
PIDS=()
for spec in "$@"; do
  IFS=: read -r TAG CFG MT WARM <<<"$spec"
  OUT=tools/train/runs/p3pilot-$TAG
  mkdir -p $OUT/league
  cp apps/web/src/content/models/t1-s1_00080.udnn apps/web/src/content/models/t2-s1_00960.udnn \
     apps/web/src/content/models/t3-s2_00400.udnn $OUT/league/
  EXTRA=()
  if [ "${WARM:-}" = warm ]; then EXTRA+=(--set 'init_udnn="apps/web/src/content/models/boss-b1_07630.udnn"'); fi
  $PY -B tools/train/scripts/launch.py "$CFG" --out-dir "$OUT" --name "p3pilot-$TAG" \
     --set total_steps=10000000000 --set eval_every=10 --set print_every=1 --set ckpt_every=20 \
     --set league_dir="\"$OUT/league\"" --set-env max_ticks=$MT "${EXTRA[@]}"
  PIDS+=("$($PY -c "import json;print(json.load(open('$OUT/launch.json'))['pid'])")")
  echo "$(date +%T) started $TAG pid=${PIDS[-1]} cfg=$CFG max_ticks=$MT ${WARM:-cold}"
done
sleep "$DUR"
for p in "${PIDS[@]}"; do taskkill //PID "$p" //T //F >/dev/null 2>&1 && echo "$(date +%T) killed $p"; done
sleep 3
echo done
