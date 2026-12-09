#!/usr/bin/env bash
# 本机（Git Bash）运行：把 VPS 上的游戏服务器切回旧 release 并重启、健康检查。
#   bash apps/server/deploy/rollback.sh              切到 current 之前最新的 release
#   bash apps/server/deploy/rollback.sh <stamp>      切到指定 release（如 20261209-230000Z）
#   bash apps/server/deploy/rollback.sh --status     只查看 release 列表、current 与服务状态
# 只切 /opt/danmaku/current 符号链接；数据库不动。若某次升级改了库结构且旧代码读不了（见 DEPLOY.md“升级与回滚”），
# 需另外按 DEPLOY.md 用 /opt/danmaku/data/backup-<stamp>.db 恢复。
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
VPS="${VPS:-ubuntu@82.47.146.198}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/sbot_vps}"
SSH_OPTS=(-i "$SSH_KEY" -o BatchMode=yes -o StrictHostKeyChecking=yes)

arg="${1:-}"
if [ "$arg" = "--status" ]; then
  ssh "${SSH_OPTS[@]}" "$VPS" "sudo bash -s -- status" < "$here/remote.sh"
  exit 0
fi
if [ -n "$arg" ] && ! [[ "$arg" =~ ^[0-9]{8}-[0-9]{6}Z$ ]]; then
  echo "用法：rollback.sh [<YYYYMMDD-HHMMSSZ> | --status]" >&2; exit 2
fi
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$VPS" "sudo bash -s -- rollback $arg" < "$here/remote.sh"
