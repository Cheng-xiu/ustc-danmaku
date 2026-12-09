#!/usr/bin/env bash
# 在 VPS 上以 root 执行的部署动作（由本机 deploy.sh / rollback.sh 通过 `ssh ... sudo bash -s -- <子命令>` 送过去，
# 不在 VPS 上保存或修改代码）。只操作 /opt/danmaku、/etc/systemd/system/danmaku.service 与 danmaku 服务本身。
#
# 子命令：
#   activate <stamp> <tarball_sha256> [--unit]   解压 /tmp/danmaku-<stamp>.tar.gz 为新 release，校验、备份库、
#                                                切 current、重启、健康检查；失败自动切回上一个 release
#   rollback [<stamp>]                           切到指定 release（默认 current 之前最新的一个），重启并健康检查
#   status                                       打印 release 列表、current、服务状态与资源占用
set -euo pipefail

BASE=/opt/danmaku
REL="$BASE/releases"
CUR="$BASE/current"
DATA="$BASE/data"
NODE="$BASE/node/bin/node"
UNIT=/etc/systemd/system/danmaku.service
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:80/api/health}"
INDEX_URL="${INDEX_URL:-http://127.0.0.1:80/}"
KEEP_RELEASES="${KEEP_RELEASES:-5}"
KEEP_BACKUPS="${KEEP_BACKUPS:-5}"

log() { printf '[remote] %s\n' "$*" >&2; }
die() { log "错误：$*"; exit 1; }

[ "$(id -u)" = 0 ] || die "需要 root（通过 sudo 运行）"

health() {
  # 等服务起来：最多 30 秒；同时要求 systemd 认为服务 active，且首页（网页单文件）也能取到
  local i
  for i in $(seq 1 30); do
    if systemctl is-active --quiet danmaku && curl -fsS -m 3 "$HEALTH_URL" >/dev/null 2>&1 \
       && curl -fsS -m 10 -o /dev/null "$INDEX_URL" 2>/dev/null; then
      log "健康检查通过（第 ${i} 秒）：$(curl -fsS -m 3 "$HEALTH_URL")"
      return 0
    fi
    sleep 1
  done
  log "健康检查失败；最近日志："
  journalctl -u danmaku -n 30 --no-pager >&2 || true
  return 1
}

restart_svc() {
  # 连续崩溃会触发单元的 StartLimitBurst，之后 restart 会被拒绝；切版本后先清掉失败计数
  systemctl reset-failed danmaku 2>/dev/null || true
  systemctl restart danmaku || true
}

switch_to() {
  # 原子切换符号链接
  local target="$1"
  [ -d "$target" ] || die "release 不存在：$target"
  ln -sfn "$target" "$BASE/current.new"
  mv -Tf "$BASE/current.new" "$CUR"
  log "current → $(readlink "$CUR")"
}

backup_db() {
  local tag="$1"
  if [ -f "$DATA/danmaku.db" ]; then
    local out="$DATA/backup-$tag.db"
    # VACUUM INTO 产生一致快照，服务运行中也安全；以 danmaku 用户执行，文件属主保持一致
    rm -f -- "$out"
    sudo -u danmaku "$NODE" --no-warnings -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('$DATA/danmaku.db');d.exec(\"VACUUM INTO '$out'\");d.close()" \
      || die "数据库备份失败，停止部署（current 未改动）"
    chmod 0600 "$out"
    log "数据库已备份：$out（$(stat -c %s "$out") 字节）"
    # 只保留最近 KEEP_BACKUPS 份
    ls -1t "$DATA"/backup-*.db 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -f --
  else
    log "还没有数据库，跳过备份"
  fi
}

prune_releases() {
  local cur prev keep
  cur="$(readlink -f "$CUR" || true)"
  prev="${1:-}"
  keep=0
  for d in $(ls -1d "$REL"/*/ 2>/dev/null | sed 's#/$##' | sort -r); do
    if [ "$d" = "$cur" ] || [ "$d" = "$prev" ]; then continue; fi
    keep=$((keep + 1))
    if [ "$keep" -gt "$KEEP_RELEASES" ]; then log "删除旧 release $d"; rm -rf -- "$d"; fi
  done
}

cmd_activate() {
  local stamp="${1:-}" sha="${2:-}" unit="${3:-}"
  [[ "$stamp" =~ ^[0-9]{8}-[0-9]{6}Z$ ]] || die "时间戳格式不对：$stamp"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "sha256 格式不对"
  local tgz="/tmp/danmaku-$stamp.tar.gz" dest="$REL/$stamp"
  [ -f "$tgz" ] || die "找不到 $tgz"
  # 无论成败，退出时删掉上传到 /tmp 的压缩包（失败的 release 另行保留为 .failed-<stamp> 供排查）
  trap 'rm -f -- "/tmp/danmaku-'"$stamp"'.tar.gz"' EXIT
  echo "$sha  $tgz" | sha256sum -c --quiet - || die "压缩包 sha256 不符"
  local tmp="$REL/.partial-$stamp"
  rm -rf -- "$tmp"; mkdir -p "$tmp"
  tar -xzf "$tgz" --no-same-owner --no-same-permissions -C "$tmp"
  (cd "$tmp" && sha256sum -c --quiet SHA256SUMS) || { rm -rf -- "$tmp"; die "发布包内文件校验失败"; }
  if [ -e "$dest" ]; then
    # 重新部署同一发布包：只接受内容完全相同（清单一致且现有目录逐文件校验通过），复用现有目录
    if cmp -s "$tmp/SHA256SUMS" "$dest/SHA256SUMS" && (cd "$dest" && sha256sum -c --quiet SHA256SUMS); then
      rm -rf -- "$tmp"
      log "release 已存在且内容一致，重新部署：$dest"
    else
      rm -rf -- "$tmp"
      die "release 已存在但内容不同或已被改动：$dest（换一个时间戳重新打包）"
    fi
  else
    chown -R root:root "$tmp"
    chmod -R u=rwX,go=rX "$tmp"
    mv -T "$tmp" "$dest"
    log "已解压并校验：$dest"
  fi

  local prev=""
  if [ -L "$CUR" ]; then prev="$(readlink -f "$CUR")"; fi

  if [ "$unit" = "--unit" ]; then
    # systemd-analyze verify 要求文件名以 .service 结尾，先放到临时目录校验，通过后再替换
    local vdir; vdir="$(mktemp -d)"
    install -o root -g root -m 0644 "$dest/apps/server/deploy/danmaku.service" "$vdir/danmaku.service"
    if ! systemd-analyze verify "$vdir/danmaku.service" >&2; then
      rm -rf -- "$vdir"; die "systemd-analyze verify 未通过，单元与 current 均未改动"
    fi
    install -o root -g root -m 0644 "$vdir/danmaku.service" "$UNIT"
    rm -rf -- "$vdir"
    systemctl daemon-reload
    systemctl enable danmaku >&2
    log "已校验并更新 systemd 单元（已 enable）"
  fi

  backup_db "$stamp"
  switch_to "$dest"
  restart_svc
  if health; then
    prune_releases "$prev"
    log "部署完成：$stamp（上一个：${prev:-无}）"
  else
    if [ "$prev" = "$dest" ]; then
      # 重新部署的就是当前版本：没有更早的“上一个”可切，不能把正在用的目录改名
      die "重新部署 $stamp 后健康检查失败（current 未变）；可用 rollback.sh 切到更早的 release"
    fi
    # 失败的 release 改名隐藏（以点开头），避免之后的 rollback 默认选中它；保留供排查（只留最近 2 个）
    rm -rf -- "$REL/.failed-$stamp"
    mv -T "$dest" "$REL/.failed-$stamp" 2>/dev/null || true
    { ls -1d "$REL"/.failed-* 2>/dev/null | sort -r | tail -n +3 | xargs -r rm -rf --; } || true
    if [ -n "$prev" ]; then
      log "自动回滚到 $prev"
      switch_to "$prev"
      restart_svc
      health || die "回滚后健康检查仍失败，需要人工处理"
      die "新版本 $stamp 健康检查失败，已回滚到 $(basename "$prev")"
    fi
    die "新版本 $stamp 健康检查失败，且没有可回滚的上一个 release"
  fi
}

cmd_rollback() {
  local target="${1:-}" cur
  cur="$(readlink -f "$CUR")"
  if [ -z "$target" ]; then
    # current 之前（按时间戳排序）最新的一个
    target="$(ls -1d "$REL"/*/ 2>/dev/null | sed 's#/$##' | sort | awk -v c="$cur" '$0==c{print prev; exit} {prev=$0}')"
    [ -n "$target" ] || die "current（$cur）之前没有更早的 release"
  else
    [[ "$target" =~ ^[0-9]{8}-[0-9]{6}Z$ ]] || die "时间戳格式不对：$target"
    target="$REL/$target"
  fi
  [ "$target" = "$cur" ] && die "目标就是当前版本"
  switch_to "$target"
  restart_svc
  if health; then
    log "已回滚到 $(basename "$target")（原来是 $(basename "$cur")）"
  else
    log "目标版本健康检查失败，切回 $(basename "$cur")"
    switch_to "$cur"
    restart_svc
    health || die "切回后仍不健康，需要人工处理"
    die "回滚失败，已恢复原版本"
  fi
}

cmd_status() {
  echo "releases:"; ls -1 "$REL" 2>/dev/null | sed 's/^/  /'
  echo "current -> $(readlink "$CUR" 2>/dev/null || echo 无)"
  systemctl show danmaku -p ActiveState -p SubState -p MainPID -p NRestarts -p MemoryCurrent -p CPUUsageNSec -p TasksCurrent || true
  curl -fsS -m 3 "$HEALTH_URL" || echo "health 不可达"
  echo
}

sub="${1:-}"; shift || true
case "$sub" in
  activate) cmd_activate "$@" ;;
  rollback) cmd_rollback "$@" ;;
  status) cmd_status ;;
  *) die "用法：remote.sh activate <stamp> <sha256> [--unit] | rollback [<stamp>] | status" ;;
esac
