#!/usr/bin/env bash
# 构建训练环境动态库与评估器（契约 §8，任务 E）。Git Bash（Windows + MinGW GCC）与 Linux 通用。
#
#   bash tools/train/env/build.sh            # 产物在 build/train-env/
#   CC=gcc OUT=build/train-env bash tools/train/env/build.sh
#
# Windows：danmaku_env.dll + danmaku_eval.exe（MinGW GCC + OpenMP；运行库静态链接，不依赖 PATH 里的 DLL）
# Linux  ：libdanmaku_env.so + danmaku_eval
#
# 核心源文件一律读取 packages/core/sources.txt（唯一清单），不另抄一份。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT"
OUT="${OUT:-build/train-env}"
mkdir -p "$OUT"

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) WINDOWS=1 ;;
  *) WINDOWS=0 ;;
esac

if [ -z "${CC:-}" ]; then
  if [ "$WINDOWS" = 1 ] && [ -x "D:/mingw64/mingw64/bin/gcc.exe" ]; then
    CC="D:/mingw64/mingw64/bin/gcc.exe"
  else
    CC=gcc
  fi
fi
# MinGW 的 cc1 等组件需要它自己的 bin 目录在 PATH 里
CC_DIR="$(dirname "$(command -v "$CC" || echo "$CC")")"
export PATH="$CC_DIR:$PATH"

SOURCES=()
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  [ -z "$line" ] && continue
  SOURCES+=("packages/core/$line")
done < packages/core/sources.txt
echo "核心源文件：${#SOURCES[@]} 个（来自 packages/core/sources.txt）"

CFLAGS=(-std=c11 -O2 -ffp-contract=off -fopenmp -Wall -Wno-unused-function
        -DDEMO_CORE_BUILD=1 -Ipackages/core/core -Ipackages/core/ai -Itools/train/env)

if [ "$WINDOWS" = 1 ]; then
  LIB="$OUT/danmaku_env.dll"
  EVAL="$OUT/danmaku_eval.exe"
  SHARED=(-shared -DDMK_BUILD_DLL "-Wl,--out-implib,$OUT/libdanmaku_env.dll.a")
  CFLAGS+=(-D__USE_MINGW_ANSI_STDIO=1)
  STATIC_RT=(-static -static-libgcc)
else
  LIB="$OUT/libdanmaku_env.so"
  EVAL="$OUT/danmaku_eval"
  SHARED=(-shared -fPIC)
  CFLAGS+=(-fPIC)
  STATIC_RT=()
fi

echo "编译器：$CC"
"$CC" --version | head -1

echo "== $LIB"
"$CC" "${CFLAGS[@]}" "${SHARED[@]}" -o "$LIB" tools/train/env/danmaku_env.c "${SOURCES[@]}" \
  "${STATIC_RT[@]}" -lm

echo "== $EVAL"
"$CC" "${CFLAGS[@]}" -o "$EVAL" tools/train/env/danmaku_eval.c tools/train/env/danmaku_env.c \
  "${SOURCES[@]}" "${STATIC_RT[@]}" -lm

echo "完成：$LIB $EVAL"
