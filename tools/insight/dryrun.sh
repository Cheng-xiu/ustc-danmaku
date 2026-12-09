#!/usr/bin/env bash
# 第三环端到端演练（AI 虚拟玩家数据）：临时 DATA_DIR 启动本地服务器 → 上传学生模型并挂档 → 机器人灌数
# → export → features → cluster → als → push → simulate_bandit → report。
# 用法（Git Bash，仓库根）：bash tools/insight/dryrun.sh [输出目录，默认 tools/insight/runs/dryrun]
# 可调环境变量：BOTS_PER_PERSONA(4) GAMES_PER_BOT(12) BOT_MAX_TICKS(10800) CONCURRENCY(2) SEED(20261209)
#   （每局最大 tick 用 BOT_MAX_TICKS，不叫 MAX_TICKS：MAX_TICKS 是服务器 config.mjs 的回放 tick 上限（3600..720000），
#    同名会被服务器继承——过小时服务器启动即报错，否则悄悄改变服务器的上限）
#               STUDENT_MODEL(默认 输出目录/models/student_00920.udnn) ROUNDS(3000) SEEDS(20) FIG_OUT(docs/final-sprint/figures)
# 只用 1 个 CPU 跑对局模拟（单线程）+ 服务器复算线程；不碰后台训练。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
OUT="${1:-tools/insight/runs/dryrun}"
PY="${PY:-$ROOT/.venv/Scripts/python.exe}"
BOTS_PER_PERSONA="${BOTS_PER_PERSONA:-4}"
GAMES_PER_BOT="${GAMES_PER_BOT:-12}"
BOT_MAX_TICKS="${BOT_MAX_TICKS:-10800}"
CONCURRENCY="${CONCURRENCY:-2}"
SEED="${SEED:-20261209}"
STUDENT_MODEL="${STUDENT_MODEL:-$OUT/models/student_00920.udnn}"
ROUNDS="${ROUNDS:-3000}"
SEEDS="${SEEDS:-20}"
FIG_OUT="${FIG_OUT:-docs/final-sprint/figures}"
export OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=2 MKL_NUM_THREADS=2

mkdir -p "$OUT"
TMP="$(mktemp -d)"
mkdir -p "$TMP/data"
# 服务器与机器人用同一份 wasm 拷贝（别的任务可能同时重建 apps/web/public/wasm）
cp apps/web/public/wasm/demo-core.wasm apps/web/public/wasm/demo-core.mjs "$TMP/data/"
sha256sum "$TMP/data/demo-core.wasm" | awk '{print $1}' > "$OUT/wasm.sha256"
export DATA_DIR="$TMP/data" ADMIN_TOKEN="dryrun-$(date +%s)-$RANDOM" BANDIT_SEED="$SEED" WASM_PATH="$TMP/data/demo-core.wasm"
export INSIGHT_BANDIT_FROM_BOTS=1
node tools/insight/bots/local-server.mjs > "$TMP/server.out" 2> "$OUT/server.log" &
SERVER_PID=$!
cleanup() {
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do rm -rf "$TMP" 2>/dev/null && break; sleep 0.5; done
}
trap cleanup EXIT
for _ in $(seq 1 50); do grep -q LISTENING "$TMP/server.out" 2>/dev/null && break; sleep 0.2; done
URL="$(awk '/LISTENING/{print $2}' "$TMP/server.out")"
if [ -z "$URL" ]; then
  echo "本地服务器没有启动（10 秒内未打印 LISTENING），日志：" >&2
  cat "$OUT/server.log" >&2
  exit 1
fi
echo "服务器 $URL（数据目录 $TMP/data）"
T0=$(date +%s)

if [ "${LIVE_TIERS:-0}" = 1 ]; then
  # 线上同款档位（t1..t4 各自的学生模型，混合比例 1000）：配方臂与线上一致，先验的臂名才对得上
  node tools/insight/bots/setup-lab.mjs --server "$URL" --content-dir apps/web/src/content > "$OUT/setup.json"
else
  node tools/insight/bots/setup-lab.mjs --server "$URL" --model "$STUDENT_MODEL" --name student_00920 > "$OUT/setup.json"
fi
node tools/insight/bots/run-bots.mjs --server "$URL" --bots-per-persona "$BOTS_PER_PERSONA" --games-per-bot "$GAMES_PER_BOT" \
  --max-ticks "$BOT_MAX_TICKS" --concurrency "$CONCURRENCY" --seed "$SEED" --wasm-dir "$TMP/data" \
  --out "$OUT/bots.ndjson" --summary-out "$OUT/bots_summary.json" | tee "$OUT/bots_stdout.json"
T1=$(date +%s)

"$PY" -m tools.insight.features --export "$URL" --save-export "$OUT/export.ndjson" --out "$OUT/features.json"
"$PY" -m tools.insight.cluster --features "$OUT/features.json" --out "$OUT/cluster.json" --seed 0 | tee "$OUT/cluster.txt"
"$PY" -m tools.insight.als --features "$OUT/features.json" --cluster "$OUT/cluster.json" --out "$OUT/als.json" \
  --prefs tools/insight/bots/preferences.json | tee "$OUT/als.txt"
"$PY" -m tools.insight.push --server "$URL" --cluster "$OUT/cluster.json" --als "$OUT/als.json" --save "$OUT/insight.json" | tee "$OUT/push.txt"
curl -s "$URL/api/insight" > "$OUT/api_insight_after_push.json"
"$PY" -m tools.insight.simulate_bandit --out "$OUT/bandit.json" --priors "$OUT/als.json" --cluster "$OUT/cluster.json" \
  --rounds "$ROUNDS" --seeds "$SEEDS" --reward continue | tee "$OUT/bandit.txt"
"$PY" -m tools.insight.simulate_bandit --out "$OUT/bandit_server.json" --priors "$OUT/als.json" --cluster "$OUT/cluster.json" \
  --features "$OUT/features.json" --rounds "$ROUNDS" --seeds "$SEEDS" --reward server | tee "$OUT/bandit_server.txt"
"$PY" -m tools.insight.report --cluster "$OUT/cluster.json" --bandit "$OUT/bandit.json" --bandit-server "$OUT/bandit_server.json" \
  --out "$FIG_OUT" | tee "$OUT/report.txt"
T2=$(date +%s)
echo "{\"botsSeconds\": $((T1 - T0)), \"totalSeconds\": $((T2 - T0))}" > "$OUT/timing.json"
cat "$OUT/timing.json"
