#!/usr/bin/env bash
# 黄金轨迹守门员（入库版；快照数据不入库，见下）。
#
# 依赖（本机、被 .gitignore 忽略）：
#   .sprint-logs/golden/         sim 的 12 组黄金输出（4 场景 x 3 种子，另加 wait 补充）
#   .sprint-logs/golden.sha256
#   .sprint-logs/golden-native/  web_native_replay 的 10 份快照轨迹（约 100 MB）
#   .sprint-logs/golden-native.sha256
# 这些快照体量大（合计约 100 MB），只保留在本机；重新录制后本脚本可在任意时刻复核当前代码是否逐字节偏离。
#
# 黄金轨迹守门员：构建当前代码，复现并逐字节对照
#   1) .sprint-logs/golden/*  （sim 的 12 组 .out/.log/.replay）
#   2) .sprint-logs/golden-native/*.bin （web_native_replay 的 10 份快照轨迹）
# 用法：bash .sprint-logs/check-golden.sh [--no-build]
# 注意：sim 头部写入了相对路径 .sprint-logs/golden/<name>.log，所以在临时目录里以
# 相同相对路径生成，避免覆盖黄金文件。
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

if [ "${1:-}" != "--no-build" ]; then
  echo "== 构建 (build:native，含 CTest) =="
  if ! npm.cmd run build:native > .sprint-logs/check-golden-build.log 2>&1; then
    echo "FAIL: build:native 失败，见 .sprint-logs/check-golden-build.log"
    tail -30 .sprint-logs/check-golden-build.log
    exit 1
  fi
  tail -4 .sprint-logs/check-golden-build.log
fi

SIM="$ROOT/build/native/sim.exe"
NATIVE="$ROOT/build/native/web_native_replay.exe"
TMP="$ROOT/build/golden-check"
rm -rf "$TMP"
mkdir -p "$TMP/.sprint-logs/golden" "$TMP/native"

pass=0; fail=0
report() { # name ok
  if [ "$2" = 1 ]; then pass=$((pass+1)); echo "PASS $1"; else fail=$((fail+1)); echo "FAIL $1"; fi
}

echo "== sim 黄金输出 (4 场景 x 3 种子 + wait 补充) =="
( cd "$TMP" && for f in "$ROOT"/.sprint-logs/golden/*.out; do
    base="$(basename "$f" .out)"           # 例 mixed-20261006
    scen="${base%-*}"; seed="${base##*-}"
    "$SIM" --seed "$seed" --scenario "$scen" --script mixed --max-ticks 7200 \
      --replay-interval 30 --log ".sprint-logs/golden/$base.log" \
      --replay ".sprint-logs/golden/$base.replay" > ".sprint-logs/golden/$base.out" 2>/dev/null
  done )
( cd "$TMP/.sprint-logs/golden" && sha256sum -c "$ROOT/.sprint-logs/golden.sha256" 2>&1 ) | while IFS= read -r line; do
  case "$line" in *": OK") echo "PASS sim ${line%: OK}";; *) echo "FAIL sim $line";; esac
done > "$TMP/sim.result"
cat "$TMP/sim.result"
sim_fail=$(grep -c '^FAIL' "$TMP/sim.result"); sim_pass=$(grep -c '^PASS' "$TMP/sim.result")
fail=$((fail+sim_fail)); pass=$((pass+sim_pass))

echo "== web_native_replay 黄金快照 (10 份) =="
# 与 tests/web/compare-core.mjs 的 cases 一致：文件名 native-lo-hi-students-width-manual.bin
run_native() { # lo hi students width height manual
  "$NATIVE" "$TMP/native/native-$1-$2-$3-$4-$6.bin" "$1" "$2" "$3" "$4" "$5" "$6" > /dev/null 2>&1
}
run_native 20261006 0 3 960 720 0
run_native 12345 0 1 960 720 0
run_native 2596069104 305419896 8 960 720 0
run_native 20261007 0 3 1120 617.1428833 0
run_native 7654321 0 8 1280 540 0
run_native 13579 0 3 650 1063.38464 0
run_native 20261006 0 3 960 720 1
run_native 20261007 0 3 1120 617.1428833 1
run_native 7654321 0 8 1280 540 1
run_native 13579 0 3 650 1063.38464 1
( cd "$TMP/native" && sha256sum -c "$ROOT/.sprint-logs/golden-native.sha256" 2>&1 ) | while IFS= read -r line; do
  case "$line" in *": OK") echo "PASS native ${line%: OK}";; *) echo "FAIL native $line";; esac
done > "$TMP/native.result"
cat "$TMP/native.result"
n_fail=$(grep -c '^FAIL' "$TMP/native.result"); n_pass=$(grep -c '^PASS' "$TMP/native.result")
fail=$((fail+n_fail)); pass=$((pass+n_pass))

echo "== 汇总: PASS=$pass FAIL=$fail =="
if [ "$fail" -eq 0 ] && [ "$pass" -ge 22 ]; then echo "ALL PASS"; exit 0; else echo "FAIL"; exit 1; fi
