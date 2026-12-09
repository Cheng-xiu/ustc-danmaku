#!/usr/bin/env bash
# VPS 资源看门（只读 ssh）：每 INTERVAL 秒采样一次 danmaku/pmrec 的状态与资源，写 TSV，并维护 --guard-file：
#   danmaku 的 CPU 占“配额”（CPUQuota=60%，即 0.6 个核）的比例连续 3 次采样 > 80%，或 danmaku/pmrec 不是 active、
#   pmrec 的 NRestarts/MainPID 变了 → 写 PAUSE；条件解除后写 OK。run-bots.mjs 的 --guard-file 读取它。
# 只用 systemctl show / cat /proc，不改 VPS 上任何东西，不读任何密钥或 .env。
# 用法：bash tools/insight/bots/vps-watch.sh <输出 TSV> <guard 文件> [间隔秒=6]   （Ctrl-C/kill 结束；结束时在 TSV 末尾写 SUMMARY）
set -u
OUT="${1:?输出 TSV}"; GUARD="${2:?guard 文件}"; INTERVAL="${3:-6}"
SSH=(ssh -i "$HOME/.ssh/sbot_vps" -o BatchMode=yes -o ConnectTimeout=8 ubuntu@82.47.146.198)
REMOTE='echo ts=$(date +%s.%N); systemctl show -p ActiveState,MemoryCurrent,MemoryPeak,CPUUsageNSec,NRestarts,MainPID danmaku; echo pmrec_active=$(systemctl is-active pmrec); systemctl show -p MainPID,NRestarts pmrec | sed "s/^/pmrec_/"; echo load=$(cut -d" " -f1-3 /proc/loadavg); echo memavail_kb=$(awk "/MemAvailable/{print \$2}" /proc/meminfo)'
echo -e "ts\tdanmaku\tmemCurMiB\tmemPeakMiB\tcpuPctOfQuota\tload1\tmemAvailMiB\tpmrec\tpmrecPid\tpmrecRestarts\tguard" > "$OUT"
echo OK > "$GUARD"
prev_ns=""; prev_ts=""; over=0; base_pid=""; base_rs=""; maxcpu=0; maxmem=0; maxpeak=0
summary() { echo -e "SUMMARY\tmaxCpuPctOfQuota=$maxcpu\tmaxMemCurMiB=$maxmem\tmaxMemPeakMiB=$maxpeak" >> "$OUT"; echo OK > "$GUARD"; exit 0; }
trap summary INT TERM
while true; do
  raw="$("${SSH[@]}" "$REMOTE" 2>/dev/null)" || { echo -e "$(date +%s)\tSSH_FAIL" >> "$OUT"; sleep "$INTERVAL"; continue; }
  get() { echo "$raw" | sed -n "s/^$1=//p" | head -1; }
  ts=$(get ts); ns=$(get CPUUsageNSec); mem=$(get MemoryCurrent); peak=$(get MemoryPeak); st=$(get ActiveState)
  pm=$(get pmrec_active); ppid=$(get pmrec_MainPID); prs=$(get pmrec_NRestarts); load=$(get load); av=$(get memavail_kb)
  cpu=0
  if [ -n "$prev_ns" ] && [[ "$ns" =~ ^[0-9]+$ ]]; then
    cpu=$(awk -v n="$ns" -v p="$prev_ns" -v t="$ts" -v q="$prev_ts" 'BEGIN{d=t-q; if(d<=0){print 0}else{printf "%.1f",(n-p)/1e9/d/0.6*100}}')
  fi
  prev_ns="$ns"; prev_ts="$ts"
  [ -z "$base_pid" ] && { base_pid="$ppid"; base_rs="$prs"; }
  if awk -v c="$cpu" 'BEGIN{exit !(c>80)}'; then over=$((over+1)); else over=0; fi
  g=OK
  [ "$over" -ge 3 ] && g=PAUSE
  [ "$st" != active ] && g=PAUSE
  [ "$pm" != active ] && g=PAUSE
  [ "$ppid" != "$base_pid" ] || [ "$prs" != "$base_rs" ] && g=PAUSE
  echo "$g" > "$GUARD"
  memm=$(awk -v m="$mem" 'BEGIN{printf "%.1f",m/1048576}'); peakm=$(awk -v m="$peak" 'BEGIN{printf "%.1f",m/1048576}'); avm=$(awk -v m="$av" 'BEGIN{printf "%.0f",m/1024}')
  echo -e "$ts\t$st\t$memm\t$peakm\t$cpu\t${load%% *}\t$avm\t$pm\t$ppid\t$prs\t$g" >> "$OUT"
  awk -v c="$cpu" -v m="$maxcpu" 'BEGIN{exit !(c>m)}' && maxcpu=$cpu
  awk -v c="$memm" -v m="$maxmem" 'BEGIN{exit !(c>m)}' && maxmem=$memm
  awk -v c="$peakm" -v m="$maxpeak" 'BEGIN{exit !(c>m)}' && maxpeak=$peakm
  sleep "$INTERVAL"
done
