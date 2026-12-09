#!/usr/bin/env bash
# 本机（Git Bash）运行：把 make-release.mjs 产出的发布包部署到 VPS。
#   bash apps/server/deploy/deploy.sh build/release-server/danmaku-<stamp>.tar.gz [--unit]
#     --unit   同时用发布包里的 danmaku.service 更新 /etc/systemd/system/danmaku.service（先 systemd-analyze verify）
# 流程：本机核对 .sha256 → scp 到 VPS /tmp → 远端 remote.sh activate：解压到 /opt/danmaku/releases/<stamp>、
#       逐文件 sha256 校验、root 只读、备份数据库、原子切 current、重启、本机回环健康检查；
#       失败自动切回上一个 release 并重启。最后从本机走外网再查一次 /api/health。
# 环境变量：VPS（默认 ubuntu@82.47.146.198）、SSH_KEY（默认 ~/.ssh/sbot_vps，只使用不读取）、PUBLIC_URL（默认 http://82.47.146.198）
# 首次部署（建用户、装 Node、写 env、enable 服务、开 80 端口）见 DEPLOY.md 第 2–6 节，本脚本不做。
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
VPS="${VPS:-ubuntu@82.47.146.198}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/sbot_vps}"
PUBLIC_URL="${PUBLIC_URL:-http://82.47.146.198}"
SSH_OPTS=(-i "$SSH_KEY" -o BatchMode=yes -o StrictHostKeyChecking=yes)

tgz="${1:-}"; unit="${2:-}"
[ -f "$tgz" ] || { echo "用法：deploy.sh <danmaku-<stamp>.tar.gz> [--unit]" >&2; exit 2; }
name="$(basename "$tgz")"
stamp="${name#danmaku-}"; stamp="${stamp%.tar.gz}"
[[ "$stamp" =~ ^[0-9]{8}-[0-9]{6}Z$ ]] || { echo "文件名应为 danmaku-YYYYMMDD-HHMMSSZ.tar.gz" >&2; exit 2; }
[ -z "$unit" ] || [ "$unit" = "--unit" ] || { echo "第二个参数只能是 --unit" >&2; exit 2; }

sha="$(sha256sum "$tgz" | awk '{print $1}')"
if [ -f "$tgz.sha256" ]; then
  want="$(awk '{print $1}' "$tgz.sha256")"
  [ "$sha" = "$want" ] || { echo "本机压缩包 sha256 与 $tgz.sha256 不符" >&2; exit 1; }
fi
echo "[deploy] $name sha256=$sha"

scp "${SSH_OPTS[@]}" -q "$tgz" "$VPS:/tmp/danmaku-$stamp.tar.gz"
echo "[deploy] 已上传到 /tmp/danmaku-$stamp.tar.gz"

# remote.sh 通过标准输入送达，以 root 执行；它自己负责失败回滚
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$VPS" "sudo bash -s -- activate $stamp $sha $unit" < "$here/remote.sh"

# 外网复查（远端回环健康检查已经通过；这里确认防火墙与端口对外也正常）
for i in 1 2 3 4 5; do
  if out="$(curl -fsS -m 10 "$PUBLIC_URL/api/health")"; then
    echo "[deploy] 外网健康检查通过：$out"
    exit 0
  fi
  sleep 2
done
echo "[deploy] 警告：远端回环健康但外网 $PUBLIC_URL/api/health 不通（查 ufw 与云厂商安全组）" >&2
exit 1
