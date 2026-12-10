# 部署日志：游戏服务器上线荷兰 VPS（任务 D）

- 执行时间：2026-12-08 22:46–23:10 UTC（北京时间 12-09 06:46–07:10）。执行者：最终冲刺子代理（任务 D）。
- 依据：`VPS_HANDOFF.md`（本机 `C:\Users\jhsly\OneDrive\Desktop\LighterBot\sbot_docs\two_venue\`）、`docs/final-sprint/HANDOFF.md` §10、
  `docs/final-sprint/CONTRACT.md` 第 4 条与服务器章节。用户 2026-12-08 批准 VPS 兼作游戏服务器（不占用太多性能），只放宽这一件事。
- 结论标注：下文“已验证”均指本次实际运行并看到输出；冒烟产生的数据**全部是 AI 虚拟玩家（isBot）数据，没有任何真人数据**。
- 秘密：管理令牌在本机生成，未出现在任何输出、日志或仓库文件里（下文只写“已生成，长度 64”）。私钥只通过 `ssh -i` 使用，未读取内容。
- 没有碰：`/opt/sbot`、`/opt/pmrec`、`pmrec.service`、22 端口规则、任何密钥/钱包/`.env` 文件；没有装系统软件包；没有在 VPS 上改代码。
- 正在运行的训练 `tools/train/runs/boss-b1`（本机）未触碰。

## 0. 主机指纹核对（已验证）

```
$ ssh-keyscan -t ed25519 82.47.146.198 | ssh-keygen -lf -
256 SHA256:tSNvH9cjzd32L3QhEXdJWLYZMWSPUvZcfG/Oh2/33kI 82.47.146.198 (ED25519)
$ ssh-keygen -F 82.47.146.198 -f ~/.ssh/known_hosts | grep ed25519 | ssh-keygen -lf -
256 SHA256:tSNvH9cjzd32L3QhEXdJWLYZMWSPUvZcfG/Oh2/33kI 82.47.146.198 (ED25519)
```

与交接文档一致，继续。此后所有脚本都用 `-o BatchMode=yes -o StrictHostKeyChecking=yes`。

## 1. 只读侦察（已验证，部署前状态）

命令：`ssh ... 'uname -a; df -h /; free -m; nproc; systemctl is-active pmrec; systemctl show pmrec ...; sudo ufw status verbose; sudo ss -ltnp; ls -la /opt; id danmaku; ...'`

| 项 | 部署前 |
|---|---|
| 内核/架构 | Linux 56627 6.8.0-142-generic x86_64（Ubuntu 24.04） |
| CPU | 2 × Xeon E5-2680 v2 @ 2.80GHz |
| 磁盘 `/` | 58G，已用 4.7G（9%） |
| 内存 | 1967 MiB，used 476，available 1491；swap 1023，used 42 |
| 负载 | 0.39 / 0.23 / 0.19 |
| pmrec | `active`，MainPID 27020，自 2026-12-08 15:29:05 UTC 起，NRestarts=0，MemoryCurrent≈300 MiB（314167296） |
| pmrec CPU | 60 秒窗口 18%（单核=100%）；累计 CPUUsageNSec/运行时长 ≈ 15.7% |
| ufw | active；默认 deny incoming；只有 22/tcp（OpenSSH，v4+v6） |
| 监听端口 | 只有 22（sshd）与 127.0.0.53/54:53（resolved）；**80 端口无人占用** |
| `/opt` | 只有 `pmrec`（pmrec:pmrec 750）与 `sbot`（sbot:sbot 750） |
| `danmaku` 用户、`/etc/danmaku`、`danmaku.service` | 均不存在 |
| 工具 | curl、xz、tar、sha256sum、openssl、gpg、pidstat、mpstat 均为系统自带 |

回滚：只读，无需回滚。

## 2. 本机打包（已验证）

新增 `apps/server/deploy/make-release.mjs`。**没有运行 `npm run build`**，只收集现有产物；发现仓库里并不存在名为“构建锁”的机制，
脚本改为自带只读快照校验：打包前后各算一次来源哈希，期间被重建即失败。

使用的产物（打包时刻的最新产物）：

| 产物 | 修改时间（UTC） | 字节 | sha256 |
|---|---|---|---|
| `build/release/ustc-danmaku-endless.html` | 2026-12-08 22:35:50 | 1454064 | `752e971c4da6c24f77b00cfc746dd0a81e79a01e62854a14699f3c78f315c0f5` |
| `apps/web/public/wasm/demo-core.wasm` | 2026-12-08 22:35:41 | 101056 | `f369f7f87a6f6e28d720460d651aa7058128c1db347cc74f7c5c8718ba6a5003` |
| `apps/web/public/wasm/demo-core.mjs` | 2026-12-08 22:35:42 | 9645 | `145af9b5fa4e15e2d23b2c31d3478072dc07e7f96b35a06765302d9e1752e20f` |

- 一致性：网页单文件里内嵌的 Wasm（`bytesBase64`）sha256 = `f369f7f8…`，与独立 Wasm 相同（同一次构建）。
- `node_modules/ws` 8.23.1 = `apps/server/package.json` 锁定版本。git 提交 `1305d70`，`apps/server/deploy/` 有未提交改动（本任务的文件），已记进各 release 的 `RELEASE.json`。
- 本机先用发布目录起了一个临时服务器（127.0.0.1:18089，临时数据目录），`/api/health` 200、首页 1454064 字节、1 个 AI 虚拟玩家上传复算通过、
  `smoke.mjs` 全部 11 项通过，然后停掉并删除临时目录。

产出的发布包：

| stamp | tar.gz sha256 | 说明 |
|---|---|---|
| `20261208-225730Z` | `263cc45dde89d03218c4bcdd8ff56033861e544be397d6a032de95e9045c56e2` | 第一个上线版本 |
| `20261208-230433Z` | `5d168047a61e2c66ab8829a54ec9b6e36c951ef4ecbf66391e24a6ff25b486b8` | 同一份网页/Wasm（`--html/--wasm-dir` 复用 225730Z），只更新部署脚本；用于验证 `--unit` 与回滚 |
| `20261208-230722Z` | `edca4a38db2ce8dc988ab3e92f4d8cfcedfa8ca349db6ee127e77faec5d0d599` | 同一份网页/Wasm，部署脚本终版；**当前线上版本** |

注意：22:57:50 UTC（我打完第一个包 20 秒后）别的任务重建了 `build/release/ustc-danmaku-endless.html`（变为 2217636 字节，sha256 `fc076077…`）；
`demo-core.wasm` sha256 不变。线上仍是 22:35 那次构建的网页（已核对线上首页 sha256 = `752e971c…`），没有部署这份新网页，见“未决事项”。

回滚：本机产物在 `build/release-server/`，删除即可，不影响仓库。

## 3. Node（已验证）

```
# VPS 上：
curl -fsSO https://nodejs.org/dist/v24.19.0/SHASUMS256.txt
curl -fsSO https://nodejs.org/dist/v24.19.0/node-v24.19.0-linux-x64.tar.xz
sha256sum -c --ignore-missing SHASUMS256.txt   → node-v24.19.0-linux-x64.tar.xz: OK
# 本机另取 SHASUMS256.txt 交叉核对同一行：
14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647  node-v24.19.0-linux-x64.tar.xz（两边一致）
sudo tar -xJf ... -C /opt/danmaku/node --strip-components=1 --no-same-owner
sudo chown -R root:root /opt/danmaku/node; sudo chmod -R u=rwX,go=rX /opt/danmaku/node; find bin -type f -exec chmod 0755
/opt/danmaku/node/bin/node -v                 → v24.19.0（与本机相同）
sudo -u danmaku node -e 'require("node:sqlite")' → v24.19.0 sqlite-ok
rm -rf /tmp/danmaku-node
```

VPS 直接下载成功，未走本机中转。未做 GPG 签名校验（只做了两地 SHASUMS 交叉核对）。

回滚：`sudo rm -rf /opt/danmaku/node`。

## 4. 隔离：用户、目录、管理令牌（已验证）

```
sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin danmaku
  → uid=995(danmaku) gid=986(danmaku)；getent: danmaku:x:995:986::/nonexistent:/usr/sbin/nologin
sudo -l -U danmaku → User danmaku is not allowed to run sudo on 56627.
sudo install -d -o root -g root -m 0755 /opt/danmaku /opt/danmaku/node /opt/danmaku/releases
sudo install -d -o danmaku -g danmaku -m 0750 /opt/danmaku/data
```

管理令牌：本机 `node -e "crypto.randomBytes(32).toString('hex')"` 写入 `C:\Users\jhsly\.danmaku\admin_token`（`flag:'wx'`，不覆盖），**已生成，长度 64**；
`icacls` 去掉继承，目录只给 jhsly 与 SYSTEM，文件只给 jhsly（完全控制）。
环境文件由本机 node 组装后经 ssh 标准输入写入，未落地临时文件、未打印：

```
node -e "<组装 env>" | ssh ... 'sudo install -d -o root -g root -m 0700 /etc/danmaku;
  sudo sh -c "umask 077; cat > /etc/danmaku/danmaku.env"; sudo chown root:root ...; sudo chmod 0600 ...'
→ drwx------ root root /etc/danmaku；-rw------- root root 320 字节 danmaku.env，10 行；ADMIN_TOKEN=<len=64>
```

内容：`NODE_ENV=production PORT=80 HOST=0.0.0.0 DATA_DIR=/opt/danmaku/data STATIC_DIR=/opt/danmaku/current/web STATIC_INDEX=index.html
WASM_PATH=/opt/danmaku/current/wasm/demo-core.wasm WASM_GLUE=/opt/danmaku/current/wasm/demo-core.mjs TRUST_PROXY=0 ADMIN_TOKEN=<64 位>`。
Wasm 放在每个 release 内（不放数据目录），这样回滚时网页、Wasm、服务器代码一起回退。

回滚：`sudo rm -rf /etc/danmaku /opt/danmaku; sudo userdel danmaku; sudo groupdel danmaku`。

## 5. systemd（已验证）

单元见 `apps/server/deploy/danmaku.service`：`User=danmaku`、`EnvironmentFile=/etc/danmaku/danmaku.env`、
`AmbientCapabilities/CapabilityBoundingSet=CAP_NET_BIND_SERVICE`、`MemoryHigh=400M MemoryMax=512M MemorySwapMax=64M`、
`CPUQuota=60% CPUWeight=50 Nice=10 IOSchedulingClass=best-effort IOSchedulingPriority=7 IOWeight=50 TasksMax=64`、
`NoNewPrivileges ProtectSystem=strict ProtectHome PrivateTmp PrivateDevices ProtectProc=invisible ...`、`ReadWritePaths=/opt/danmaku/data`、
`InaccessiblePaths=-/opt/sbot -/opt/pmrec -/etc/danmaku -/root -/home`、`RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`、
`Restart=on-failure`（`StartLimitBurst=5/600s`）。

首次安装经 `deploy.sh ... --unit`。第一次运行时 `systemd-analyze verify /etc/systemd/system/danmaku.service.new` 报
`Failed to prepare filename ...: Invalid argument`（文件名必须以 `.service` 结尾），当时脚本把它当警告继续了——**这是脚本缺陷，已修正**为在临时目录用
`danmaku.service` 名校验、失败即中止。随后手动补做：

```
sudo systemd-analyze verify /etc/systemd/system/danmaku.service → 无输出，verify_rc=0
sudo systemctl enable danmaku → Created symlink .../multi-user.target.wants/danmaku.service
systemctl is-enabled / is-active → enabled / active
sudo systemd-analyze security danmaku → Overall exposure level for danmaku.service: 3.0 OK
systemctl show: User=danmaku MemoryHigh=419430400 MemoryMax=536870912 CPUQuotaPerSecUSec=600ms Nice=10 IOSchedulingClass=2 TasksMax=64
               AmbientCapabilities=cap_net_bind_service ProtectSystem=strict
ss -ltnp → 0.0.0.0:80 由 danmaku 的 node 监听
```

修正后的 `--unit` 路径在 release `20261208-230433Z` 上实际跑过：`已校验并更新 systemd 单元（已 enable）`。

沙箱实测（`sudo nsenter -t <PID> -m setpriv --reuid=danmaku ...`，即服务自己的挂载命名空间 + 服务用户）：
`/opt/pmrec`、`/opt/sbot`、`/etc/danmaku`、`/home`、`/root` 均 Permission denied；写 `current/` 与 `/etc` 为 Read-only file system；
写 `/opt/danmaku/data` 成功；`/proc/<PID>/status`：`NoNewPrivs: 1`、`CapEff=CapAmb=0x400`（只有 CAP_NET_BIND_SERVICE）。

实测时的一次失误：最初用 `sudo touch /proc/<PID>/root/opt/danmaku/current/x` 测只读，由于 `current` 是绝对路径符号链接，
被解析到宿主文件系统，在 `releases/20261208-230722Z/` 里以 root 建了一个空文件 `x`。约 1 分钟内已删除，并用
`sha256sum -c SHA256SUMS` 核对该 release 完整（`release-intact`），改用上面的 nsenter 方法复测。

回滚：`sudo systemctl disable --now danmaku; sudo rm -f /etc/systemd/system/danmaku.service; sudo systemctl daemon-reload`。

## 6. 防火墙（已验证）

```
sudo ufw allow 80/tcp → Rule added / Rule added (v6)
sudo ufw status numbered →
[1] OpenSSH ALLOW IN Anywhere   [2] 80/tcp ALLOW IN Anywhere   [3] OpenSSH (v6) ...   [4] 80/tcp (v6) ...
```

只新增这两条（v4/v6 同一命令），22 端口规则未改。为了让 `deploy.sh` 末尾的外网健康检查一次通过，这一步在第 5 步启动服务之前执行
（当时 80 端口无人监听，开放无影响）。回滚：`sudo ufw delete allow 80/tcp`。

## 7. 外网冒烟（从本机，已验证）

| 检查 | 结果 |
|---|---|
| `GET /api/health` | 200 `{"ok":true,...}` |
| `GET /api/meta` | 200；daily 2026-12-09，patch 无（v6），档位 t0..t4 |
| `GET /` | 200，1454064 字节，sha256 `752e971c…` = 已部署 release 的 `web/index.html`；gzip 传输 609102 字节，约 2.0 s |
| `run-bots.mjs --server http://82.47.146.198 --personas brute --bots-per-persona 1 --games-per-bot 2 --max-ticks 3600 --concurrency 1 --seed 20261210` | 1 个机器人 `AI·莽夫01`，2 局全部上传、`verified:true`、服务器复算击倒数 = 客户端（19 / 7）；标准模式局不入榜（设计如此） |
| `smoke.mjs --server http://82.47.146.198 --token-file ...admin_token --tag V` | 10/11 项通过，见下 |
| 计时上传（临时脚本 `build/release-server/smoke/time-uploads.mjs`，1 个机器人 `AI·计时T1`，3 局标准模式） | 3 局全部 200、verified，击倒数一致 |

`smoke.mjs` 明细（全部 AI 虚拟玩家）：
- 注册机器人 `AI·烟测V1`、`AI·烟测V2`（服务器昵称规则不收方括号，`[AI]` 自动退回 `AI·` 前缀；中途遇到一次 429 注册限流，自动等待后成功）。
- 每日一考（种子 = 当日声明，脚本学生 t0，`brute` 人格）：7720 tick、41 击倒、outcome=dead → 上传 200，`verified:true`、服务器复算 41 击倒、`counted:true`。
- 机器人每日榜（`isBot=1`）可见 `AI·烟测V1`，第 1 名；回放下载 `GET /api/runs/3` 200。
- 对决 WebSocket：create → join → ready/peerReady → start（双方种子相同）→ progress→peer(kills=2) → waveClear→reinforce(count=1) →
  dead→result（you/peer，reason=overtaken），全流程通过；机器人对决榜出现两名机器人。
- 真人榜（每日总榜、当日榜、对决榜，`isBot` 未置位）冒烟前后完全相同（均为 0 条）。
- 管理接口：无令牌 403、错误令牌 403、正确令牌 `GET /api/admin/export?since=0` 200（当时 3 行，全为 isBot）。
- **唯一失败项 `index_html`**：比对对象是本机当时的 `build/release/ustc-danmaku-endless.html`，它已被别的任务重建（2217636 字节），
  不是服务器问题；改与 release 的 `web/index.html` 比对，sha256 相同（见上表）。

线上库里现有数据：4 个 AI 虚拟玩家账号、6 局上传、1 场对决，全部 `isBot`；**没有真人数据**。

## 8. 资源（已验证）

| 指标 | 数值 |
|---|---|
| 空载 cgroup `MemoryCurrent` | 19.6 MiB（刚启动）～ 21.2 MiB（最终版本运行约 2 分钟）；进程 RSS（含 node 二进制共享页）≈ 66–68 MiB |
| 空载 CPU | 60 秒窗口 0.0%；最终版本 60 秒内 8 ms CPU |
| 冒烟/复算期间（pidstat 每 2 秒，22:59:42–23:04:12，136 个样本） | 平均 2.0%，峰值 55.5%（2 秒均值，单核=100%，低于 60% 配额）；RSS 峰值 98 MiB；cgroup `MemoryPeak` 42.3 MiB（44392448） |
| 单局复算耗时（上传往返 − 同期健康检查往返；复算线程已热） | 3858 tick ≈ 0.44 s；7200 tick ≈ 1.10 s（约 0.15 ms/tick）。冷启动（复算线程空闲 30 秒后退出）首局 6846 tick ≈ 1.86 s |
| pmrec CPU（单核=100%） | 部署前 60 秒窗口 18%；服务空载时 15%；冒烟期间 pidstat 平均 16.4%；最终 60 秒窗口 16% —— **未见明显影响** |
| pmrec 状态 | 全程 `active`，MainPID 27020 不变，NRestarts=0，MemoryCurrent ≈ 300 MiB 不变 |
| 整机内存 | 部署前 available 1491 MiB → 部署后 1477 MiB |

按 0.15 ms/tick 外推，20 分钟上限局（72000 tick）复算约 11 s，低于 `VERIFY_TIMEOUT_MS` 默认 20 s；这是外推，未实测。

## 9. 部署/回滚脚本（已验证）

新增 `deploy.sh`（本机）、`rollback.sh`（本机）、`remote.sh`（经 `ssh ... sudo bash -s` 在远端以 root 执行，不在 VPS 留存）、`smoke.mjs`；
`DEPLOY.md` 改写为实际做法（含完全撤除步骤）。实际运行：

| 操作 | 结果 |
|---|---|
| `deploy.sh danmaku-20261208-225730Z.tar.gz --unit` | 首次部署成功（暴露 verify 文件名缺陷，已修） |
| `deploy.sh danmaku-20261208-230433Z.tar.gz --unit` | 校验单元、enable、`VACUUM INTO` 备份库（163840 字节）、切换、3 秒健康、外网健康 |
| `rollback.sh` | current 230433Z → 225730Z，3 秒健康 |
| `rollback.sh 20261208-230433Z` | 切回 230433Z，3 秒健康 |
| `rollback.sh --status` | 列出 release、current、服务状态 |
| 故意损坏的发布包 `20261208-231500Z`（入口 `process.exit(3)`，仅本地临时构造，已删除） | 服务连续崩溃触发 `Start request repeated too quickly`；30 秒健康检查失败后**自动回滚**到 230433Z，健康通过，`deploy.sh` 退出码 1。停机约 37 秒（23:05:51–23:06:42 UTC 含上传） |
| `deploy.sh danmaku-20261208-230722Z.tar.gz` | 当前线上版本，备份库、切换、健康通过 |

自动回滚演练之前补了两处缺陷：切换后先 `systemctl reset-failed`（否则触发启动限流后 restart 会被拒绝），失败的 release 改名为
`.failed-<stamp>`（避免之后 `rollback.sh` 默认选中它）；演练后已删除 `.failed-20261208-231500Z` 与 `/tmp` 里的压缩包。
数据库备份改为 0600（此前两份为 0644，位于 0750 的数据目录内，已改）。现存备份：`backup-20261208-230433Z.db`、`backup-20261208-231500Z.db`（演练时生成）、`backup-20261208-230722Z.db`。

## 10. 部署后状态（23:10 UTC）

- `/opt`：`danmaku`（root 755）、`pmrec`、`sbot`（后两者未动）。`/opt/danmaku/releases`：225730Z、230433Z、230722Z；`current → 230722Z`。
- `danmaku.service`：enabled、active，NRestarts=0；`pmrec.service`：active。
- ufw：22/tcp（v4/v6）+ 80/tcp（v4/v6）。
- 公网入口：`http://82.47.146.198/`（HTTP，无域名、无 HTTPS）。

## 完全撤除（未执行，供需要时使用）

```
sudo systemctl disable --now danmaku
sudo rm -f /etc/systemd/system/danmaku.service && sudo systemctl daemon-reload
sudo ufw delete allow 80/tcp
sudo rm -rf /opt/danmaku /etc/danmaku
sudo userdel danmaku; sudo groupdel danmaku 2>/dev/null || true
```

## 未决事项

1. 线上网页是 22:35 UTC 那次构建；22:57 UTC 别的任务产生了新的 `build/release/ustc-danmaku-endless.html`（Wasm 未变）。新构建验收后用
   `node apps/server/deploy/make-release.mjs && bash apps/server/deploy/deploy.sh build/release-server/danmaku-<stamp>.tar.gz` 更新。
2. 没有 HTTPS/域名；GitHub Pages（HTTPS）版无法直接连这个 HTTP 服务器。
3. 服务器昵称规则不接受 `[AI]`，机器人统一用 `AI·` 前缀（与 `run-bots.mjs` 的既有退回逻辑一致）。
4. 长局复算耗时只做了外推；真人上线后应观察 `journalctl -u danmaku` 与 `/api/health` 的 `verifierPending`。
5. Node 包只做了 SHASUMS256 两地交叉核对，没有做 GPG 签名校验。
6. 没有真人试玩数据；浏览器端手动试玩（注册、玩一局、对决两窗口）未做，只做了脚本化的接口/WS 冒烟。

## 11. 独立复核与修复（验证代理，2026-12-08 23:12–23:20 UTC）

另一个子代理逐项复核了上面的结论，并重跑了下列检查。本节同样只有 AI 虚拟玩家数据，没有真人数据。

| 复核项 | 实际结果 |
|---|---|
| 本机外网 `GET /api/health`、`/api/meta` | 200，`ok:true`，往返约 0.58–0.59 s；meta 为 2026-12-09，patch 无（v6），档位 t0..t4 |
| 本机外网 `GET /` | 200，1454064 字节，sha256 `752e971c…` = `build/release-server/20261208-230722Z/web/index.html`；本机 `build/release/` 的单文件仍是别的任务 07:06（北京时间）重建的 `fc076077…`（2217636 字节），未部署 |
| `systemctl status/show danmaku` | enabled、active，NRestarts=0；`User=danmaku`、`MemoryHigh=400M`、`MemoryMax=512M`、`CPUQuotaPerSecUSec=600ms`、`Nice=10`、`IOSchedulingClass=2`、`TasksMax=64`、`NoNewPrivileges=yes`、`ProtectSystem=strict`、`ProtectHome=yes`、`PrivateTmp/PrivateDevices=yes`、`ReadWritePaths=/opt/danmaku/data`、`InaccessiblePaths` 与单元一致；环境文件内容未打印 |
| 进程实测 | `/proc/<PID>/status`：Uid 995、`NoNewPrivs: 1`、`CapEff=CapBnd=CapAmb=0x400`（只有 CAP_NET_BIND_SERVICE）；`systemd-analyze security` 3.0 OK；以服务挂载命名空间 + 服务用户访问 `/opt/sbot`、`/opt/pmrec`、`/etc/danmaku/danmaku.env` 均 Permission denied，写 `/opt/danmaku/node` 为 Read-only file system |
| ufw | 只有 OpenSSH（v4/v6）与 80/tcp（v4/v6）四条 |
| pmrec 与他人目录 | `pmrec` active，MainPID 27020、NRestarts=0 不变；`/opt/pmrec` 目录 mtime 15:29:29、`/opt/sbot` 13:08:46，均早于部署（`/opt/pmrec/state` 23:08 有更新，是 pmrec 自己在写）|
| 用户 | `danmaku:x:995:986::/nonexistent:/usr/sbin/nologin`，`sudo -l -U danmaku` 不允许 |
| 排行榜 | `mode=daily&scope=all` 真人榜 0 条；`&isBot=1` 1 条（`AI·烟测V1`）；对决真人榜 0 条、机器人榜 2 条（`AI·烟测V1/V2`） |
| 管理接口 | 无令牌 403、错误令牌 403、正确令牌 `export?since=0` 200（6 行，全部 isBot） |
| 令牌泄露检查 | 用令牌原文在 `docs/ apps/ tools/ tests/ build/release-server/` 全文搜索：0 处命中；本机 `C:\Users\jhsly\.danmaku`：目录只给 SYSTEM 与 jhsly，`admin_token` 只给 jhsly（icacls 核对） |

### 复核中发现并修复的缺陷

1. **“重新部署同一发布包”会直接失败**：`remote.sh activate` 遇到已存在的 `releases/<stamp>` 就 `die "release 已存在"`，
   且已上传的 `/tmp/danmaku-<stamp>.tar.gz` 留在 VPS 上。改为：同一 stamp 已存在时，只有包内 `SHA256SUMS` 与现有目录一致、且现有目录逐文件校验通过才复用，
   否则中止；并用 `trap ... EXIT` 保证成功或失败都删掉 `/tmp` 里的上传包。
2. **重新部署当前版本若健康失败，会把正在用的目录改名**：原失败分支先把 `$dest` 改名为 `.failed-<stamp>`，再判断 `prev != dest`；
   当 `dest` 就是 current 时 current 会变成悬空链接。改为 `prev == dest` 时不改名、不切换，直接报错。
3. **健康检查只看 `/api/health`**：网页单文件缺失或损坏时仍会判定成功。现在还要求回环 `GET /` 成功。
4. `.failed-*` 目录从不清理：现在只保留最近 2 个。
5. `DEPLOY.md` 第 5 节恢复数据库的命令先 `systemctl stop` 再 `cd /opt/danmaku/data`：ubuntu 用户进不了 0750 的 data 目录，`cd` 失败会让服务停在 stopped。
   改为绝对路径 + sudo，且无论 cp 成败都会 `start`（该命令本身未实际执行）。
6. `smoke.mjs` 用法示例让 `--html` 指向 `build/release/` 的单文件，那里会被别的任务重建，导致 `index_html` 误报（上文唯一失败项的原因）。用法改为指向已部署 release 的 `web/index.html`。

注意：`deploy.sh`/`rollback.sh` 每次从本机仓库读取 `remote.sh` 送到远端，所以修复立即生效；已部署 release 包内附带的 `apps/server/deploy/` 只是旧副本，供现场查阅。

### 修复后的实际演练

| 操作 | 结果 |
|---|---|
| `deploy.sh danmaku-20261208-230722Z.tar.gz`（重新部署同一发布包，23:15:11–23:15:30） | `release 已存在且内容一致，重新部署`；备份库、切换、第 3 秒回环健康（含首页）、外网健康通过；退出码 0；`/tmp` 无残留 |
| 故意损坏的发布包 `20261208-231549Z`（230722Z 的副本删掉 `web/index.html` 并重算 `SHA256SUMS`，本机临时构造，用后已删） | 进程正常起来、`/api/health` 正常，但首页 404 → 30 秒后判失败，改名 `.failed-20261208-231549Z`，**自动回滚**到 230722Z，第 3 秒健康通过，`deploy.sh` 退出码 1；外网首页 200、1454064 字节。期间接口可用、首页约 30 秒不可用（23:16:11–23:16:41） |
| 演练后 | `rollback.sh --status`：current → 230722Z，active，NRestarts=0；已删除 `.failed-20261208-231549Z`；`/tmp` 无 `danmaku-*` 包；pmrec active、MainPID 不变 |

演练留下的数据库备份：`backup-20261208-231549Z.db`（与当前库同内容，属正常快照，可按保留 5 份规则自然淘汰）。

补充未决：服务只监听 `0.0.0.0:80`（`HOST=0.0.0.0`），ufw 的 80/tcp (v6) 规则目前没有对应的 IPv6 监听，无害但无用；需要 IPv6 时再改 `HOST`。

## 12. 第 3 波 B 集成后重新部署（INT4，2026-12-09 00:28–00:31 UTC，北京时间 08:28–08:31）

基于提交 `286645c`（第 3 波 B 集成提交）的构建产物打包并部署。以下均为实际命令与输出摘要；令牌从本机 `C:/Users/jhsly/.danmaku/admin_token` 读入环境变量使用，未打印。

| 步骤 | 命令 | 结果 |
|---|---|---|
| 部署前只读检查 | `ssh … 'systemctl is-active danmaku pmrec; …'` | danmaku、pmrec 均 active；pmrec MainPID 27020、NRestarts 0；current → `20261208-230722Z`；外网 `/api/health` ok |
| 本机构建 | `npm.cmd run build`（同一工作区，随后提交为 `286645c`） | 单文件 2,225,133 字节，sha256 `e3965f4e…72ba1b`；内嵌 wasm 101,056 字节 |
| 打包 | `node apps/server/deploy/make-release.mjs --require-clean` | stamp `20261209-002852Z`，57 个文件，tar sha256 `00f1c93c7aa7a723375f944356002a15dd3d14e3ba787a2660133108ea5a1efc`；`embeddedWasmMatches: true`；wasm sha256 `f369f7f8…6a5003`、胶水 `145af9b5…`（与上一版相同，复算核心未变）；`gitCommit 286645c`，`dirtyServerPaths 0`；ws 8.23.1 |
| 单元文件 | 与 `20261208-230722Z` 包内 `danmaku.service` 比较 | 完全相同，未加 `--unit` |
| 部署 | `bash apps/server/deploy/deploy.sh build/release-server/danmaku-20261209-002852Z.tar.gz` | 解压校验通过；备份库 `backup-20261209-002852Z.db`（163,840 字节）；current → `20261209-002852Z`；回环健康第 3 秒通过；外网健康检查通过；exit 0 |
| 首页核对 | `curl http://82.47.146.198/` | 200，2,225,133 字节，sha256 `e3965f4e…72ba1b`，与本机 `build/release` 单文件一致，约 2.6 s |
| 上传学生模型 | `POST /api/admin/models?role=student&gen=<累计更新数>&name=<文件名>`，请求体为 `apps/web/src/content/models/*.udnn` | 4 个都是 201：id 1 `t1-s1_00080` 哈希 3885994504、id 2 `t2-s1_00960` 3794427945、id 3 `t3-s2_00400` 3473735154、id 4 `t4-s2_02289` 3030007434，各 142,952 字节；`GET /api/models/1..4` 的 sha256 与本机文件逐一相同 |
| 写档位表 | `POST /api/admin/tiers`，请求体为 `tiers.json` 只取 `{id,name,studentModelHash,mixPermille}` | 200 |
| 档位核对 | `GET /api/meta` | `tiers` 与网页内嵌 `tiers.json`（四键投影）完全相同；四个哈希都出现在线上首页单文件中；`meta.daily` 仍为 t0、flags 1（`DAILY_TIER` 默认 t0，未改） |
| 部署后状态（00:30:44 UTC） | `ssh … 'systemctl …; ls -a /opt/danmaku/releases'` | danmaku active、NRestarts 0，MemoryCurrent 24.8 MiB、MemoryPeak 25.5 MiB；pmrec active、MainPID 27020 未变、NRestarts 0；releases 保留 225730Z、230433Z、230722Z、002852Z，无 `.failed-*`；`/tmp` 无上传包（只有 systemd 的 PrivateTmp 目录）；外网 `/api/health` ok |

说明与未决：

- 本次没有运行 `smoke.mjs`（避免再注册 AI 虚拟玩家账号），也没有在线上实际上传一局 NN 档位（flags 含 4）的回放；服务器对 NN 学生档位的复算只在本机测试中验证过（`apps/server` 77/77、`tier-models` 的 Node `runReplay` 复算一致），**未在 VPS 上验证**。
- 线上数据仍只有 AI 虚拟玩家（`isBot`）数据，没有真人数据。
- 回滚到上一版：`bash apps/server/deploy/rollback.sh`（会回到 `20261208-230722Z`，那一版网页内嵌的档位全为“尚未训练”；库里的模型与档位表不会随之回退，联网时 `/api/meta` 仍下发 NN 档位，需要时再 `POST /api/admin/tiers` 改回）。

## 13. 线上 NN 档位复算验证、机器人灌数与第三环质心推送（2026-12-09，任务 ON；全部为 AI 虚拟玩家数据）

对象：线上 `http://82.47.146.198/`，release `20261209-002852Z`（提交 286645c）。本任务只用公开 API 与管理 API（`/api/admin/export`、`/api/admin/insight`）写数据，没有部署任何东西，ssh 只做只读查看；管理令牌只从 `~/.danmaku/admin_token` 读入环境变量，不打印、不入库。线上至今没有任何真人数据。

### 13.1 NN 档位（t2、t4）复算——已在 VPS 上验证

用 `run-bots.mjs --tier <id> --no-quit` 强制档位（flags 含学生 NN 位，回放头 `studentModelHash` 与 `student.nn_mix_permille=1000` 来自线上 `/api/meta` 的档位表），机器人用同一份 Wasm 打完整局后走真实 `POST /api/runs`。结果（`tools/insight/runs/live/nn-*.ndjson`）：

| 档位 | 人格 | 最大 tick | 实际 tick | 客户端击倒 | 服务器击倒 | 复算 | 上传往返 |
|---|---|---|---|---|---|---|---|
| t2 | brute | 10800 | 9154（Boss 死亡） | 5 | 5 | 通过 | 2202 ms |
| t2 | control | 10800 | 10800（截断） | 17 | 17 | 通过 | 2709 ms |
| t4 | brute | 10800 | 10008（Boss 死亡） | 3 | 3 | 通过 | 1704 ms |
| t4 | control | 10800 | 10800（截断） | 8 | 8 | 通过 | 2212 ms |
| t2 / t4 | balanced（短局探测） | 3600 / 虚拟弃局于 1582 | 3600 / 1582 | 0 / 0 | 0 / 0 | 通过 | 2095 / 625 ms |

- 复算失败 0；击倒数全部一致（两局短局 0 击倒只能说明复算不报错）。没有出现模型未加载、哈希不符、配方不一致。
- 单局复算含网络的上传往返约 0.6–2.7 s（10800 tick 的 NN 局约 1.7–2.7 s）；随后 80 局灌数里，全部 80 局上传往返中位数 2.33 s、最大 4.4 s，t1–t4 的 NN 局均值 2.34 s（`fill.ndjson` 的 `uploadMs`）。
- VPS 资源（ssh 只读，6 s 采样）：danmaku 的 CPU 取 `CPUUsageNSec` 差分按配额 0.6 核折算，单次采样窗口最高 41%（灌数全程均值 15.4%），从未触及 80% 暂停线；`MemoryPeak` 70.3 MiB（部署后基线 25–30 MiB；`MemoryHigh` 400M）；load1 最高 1.16；MemAvailable 最低 1421 MiB；pmrec 全程 active、MainPID 27020、NRestarts 0；danmaku NRestarts 0。CPU 是窗口平均，更短的瞬时峰值没有测。

### 13.2 灌数

命令（Git Bash，仓库根；先开资源看门，再灌数）：

```bash
R=tools/insight/runs/live; mkdir -p $R
nohup bash tools/insight/bots/vps-watch.sh $R/watch-fill.tsv $R/guard-fill.txt 6 >/dev/null 2>&1 &
node tools/insight/bots/run-bots.mjs --server http://82.47.146.198 --bots-per-persona 2 --games-per-bot 5 --daily-bots 1 \
  --max-ticks 10800 --concurrency 1 --pace-ms 2500 --guard-file $R/guard-fill.txt --nick-prefix "AI·" --name-tag L --seed 20261210 \
  --out $R/fill.ndjson --summary-out $R/fill.summary.json
```

`vps-watch.sh` 在 danmaku CPU 连续 3 次采样超过配额的 80%、danmaku 或 pmrec 不是 active、pmrec 的 MainPID 或 NRestarts 变化时，把 guard 文件写成 `PAUSE`；`run-bots.mjs` 每局开始前读它并等待。本次全程 0 次 PAUSE。串行、每局上传后再等 2.5 s（线上上传限流本身每 5 s 一次，客户端遇 429 按 `retry-after` 重试），注册受每 IP 每分钟 1 次限制，总墙钟 783 s。

结果：8 人格 × 2 机器人 × 5 局 = 80 局（每人格 10 局；每人格第 1 个机器人的第 0 局为每日一考，其余为 standard 且按 `/api/recommend` 配方）。上传 80、复算通过 80、失败 0、击倒数一致 80/80。结局：Boss 死亡 13、虚拟弃局 5、10800 tick 截断 62。配方：daily 8（t0:0）、t0:0 10、t1:1000 14、t2:1000 9、t3:1000 18、t4:1000 21。每日一考 8 局：入榜 1（乱按，16 击倒）、`copied_replay` 1（莽夫：脚本 AI 是确定性的，与此前冒烟账号 `AI·烟测V1` 的同种子同人格回放指纹相同，按设计入库不入榜）、`abandoned` 6（截断，不是 Boss 死亡）。

- `banditLearnFromBots` 保持 false：用 `/api/admin/export` 核对，线上全部 92 条机器人局的 `recommendation` 均为 null（未挂接推荐，不进汤普森计数）；没有读 `/etc/danmaku/danmaku.env`，所以这是行为上的核对，不是读配置。
- 榜单：`/api/leaderboard?mode=daily&scope=all`（真人）`entries` 为空；`isBot=1` 有 2 条（`AI·烟测V1`、`AI·乱按L01`）。
- `/api/insight`：`humanRuns 0`、`botRuns 92`、机器人账号 25 个（本次 16 + NN 验证 6 + 此前冒烟 3）。`/api/admin/export` 共 92 行，全部 `isBot`、`botMeta.persona` 齐全。

### 13.3 第三环质心推送

此前 `tools/insight/runs/dryrun` 的先验臂名是旧阶梯（`t1:250` … `t4:1000`），与线上档位表（t1–t4 的 mix 都是 1000）对不上，推上去只有 `t0:0` 与 `t4:1000` 起作用。因此用线上同款档位重跑了本机实验室（临时 DATA_DIR，没有对 VPS 跑 lab 流程），再推：

```bash
LIVE_TIERS=1 FIG_OUT=tools/insight/runs/live-lab/figs bash tools/insight/dryrun.sh tools/insight/runs/live-lab
PY=.venv/Scripts/python.exe; R=tools/insight/runs/live-lab
$PY -m tools.insight.push --server http://82.47.146.198 --cluster $R/cluster.json --als $R/als.json --save $R/insight-live.json --dry-run
ADMIN_TOKEN="$(cat ~/.danmaku/admin_token)" $PY -m tools.insight.push --server http://82.47.146.198 --cluster $R/cluster.json --als $R/als.json --save $R/insight-live.json
curl -s http://82.47.146.198/api/insight     # personaSource 应为 lab，bots.personaShare 出现画像名
```

结果：HTTP 200，画像名为 桃李专精型、金矿专精型、精算型、养生型、控场型（k=5，轮廓系数 0.342，n=384 局机器人数据），先验含这 5 个画像与 `new`，臂为 `t0:0`、`t1:1000` … `t4:1000`；`/api/insight` 的 `personaSource` 变为 `lab`，机器人局的画像分布从“新玩家/莽夫型/精算型”变为“新玩家 0.68、桃李专精型 0.16、金矿专精型 0.16”。请求体存于 `tools/insight/runs/live-lab/insight-live.json`（sha256 前 16 位 `89c61c2a2d17ab27`）。`/api/meta` 没有画像字段，画像名在 `/api/insight` 与推荐接口的 `persona` 里。

### 13.4 12-10 真人试玩前的重复检查（可直接复制）

```bash
# 1) 健康与元数据、首页比对、每日一考、对决等（会注册 2 个 AI· 机器人账号；--html 指向已部署 release 的 web/index.html）
node apps/server/deploy/smoke.mjs --server http://82.47.146.198 --html build/release-server/<已部署stamp>/web/index.html --token-file "$HOME/.danmaku/admin_token"
# 2) NN 档位复算（每档 1 局；verified、击倒数一致才算过）
R=tools/insight/runs/live; for T in t1 t2 t3 t4; do
  node tools/insight/bots/run-bots.mjs --server http://82.47.146.198 --personas control --games-per-bot 1 --max-ticks 10800 --concurrency 1 \
    --tier $T --no-quit --nick-prefix "AI·" --name-tag R$T --out $R/recheck-$T.ndjson >/dev/null; sleep 8
  node -e "const r=JSON.parse(require('fs').readFileSync('$R/recheck-$T.ndjson','utf8'));console.log('$T',r.status,r.verified,r.kills,r.serverKills,r.killsMatch,r.uploadMs+'ms')"
done
# 3) 资源与服务状态（只读）
ssh -i ~/.ssh/sbot_vps -o BatchMode=yes ubuntu@82.47.146.198 'systemctl is-active danmaku pmrec; systemctl show -p MemoryCurrent,MemoryPeak,NRestarts danmaku; systemctl show -p MainPID,NRestarts pmrec; top -b -n1 | head -12'
# 4) 真人榜应只含真人；机器人榜单独
curl -s "http://82.47.146.198/api/leaderboard?mode=daily&scope=all"; curl -s "http://82.47.146.198/api/leaderboard?mode=daily&scope=all&isBot=1"
```

已按第 2 步循环实跑一遍（`AI·控场Rt101` 等四个新账号，10800 tick）：t1 18/18 击倒、4036 ms；t2 17/17、2469 ms；t3 17/17、2704 ms；t4 14/14、2158 ms；四档均 200、`verified`、击倒数一致，所以 t1–t4 都已在 VPS 上逐档验证。机器人账号每次都是新注册，受每 IP 注册限流；真人试玩期间不要大量灌数。试玩开始前线上只有 AI 虚拟玩家数据，真人数据从试玩开始才有。

## 14. 第 4 波 A 重新部署：新手默认档位（2026-12-09）

基于提交 `d972027`（`make-release.mjs --require-clean`，`dirtyServerPaths` 0）打包 `danmaku-20261209-012714Z`，`deploy.sh` 部署（sha256 `c0ed66de…ae11a001`，未加 `--unit`）。远端流程成功：解压校验、数据库备份 `backup-20261209-012714Z.db`（2203648 字节）、切 `current`、重启、第 3 秒回环健康检查通过；上一个 release 为 `20261209-002852Z`（可用 `rollback.sh` 回退）。

外网核对（均为本次实测）：
- 首页字节 2225801，sha256 `6d06b17c…43cb3`，与本机 `build/release/ustc-danmaku-endless.html` 及发布包 `web/index.html` 一致。
- `/api/health` 正常；`/api/meta` 档位 t0（脚本学生）加 t1–t4 四个 NN 档，t1–t4 模型仍在，`mixPermille` 均为 1000。
- 新建一个 `isBot` 账号（`AI·冷启动核验`）请求 `/api/recommend`：返回 t0:0，原因为“第一次玩先从旁听生开始，打得顺手后会自动推荐更强的学生”，即冷启动只推 t0。
- 服务器状态：danmaku 与 pmrec 均 active，danmaku `NRestarts=0`（部署后新 MainPID 98706）。
- 数据说明：线上仍没有任何真人数据；新手保护规则的阈值与先验来自 AI 虚拟玩家评估，真人上线后需重新校准。本次新增 1 个机器人账号、0 局。

## 15. 上传 Boss 阶段一模型（任务 BFS，2026-12-09）

`POST /api/admin/models?role=boss&gen=7630&name=boss-b1_07630`（管理令牌只读取使用），请求体为 `boss-b1_07630.udnn`：HTTP 201，`{"id":5,"role":"boss","hash":3073173865,"size":200892,"duplicate":false}`。`GET /api/models/5` 返回 200、200,892 字节，sha256 `4e3179c7…45d4e` 与本机文件一致。`/api/meta` 的 `models.boss` 现有该条（gen 7630），学生模型四条不变。契约没有要求对决 AI 的 Boss 模型在 meta 里额外声明（回放头 `bossModelHash` 由服务器按库取字节复算）。**没有部署网页**，线上首页仍是旧版（2,225,801 字节），由集成代理重新部署。（后续：第 4 波 B 已部署，线上为 2,503,891 字节 / `b84bb56…`；本句是当时状态。）

## 补丁 v7「教学改革第 1 版」推送与内嵌（任务 BAL7S，2026-12-09）

数据口径：补丁来自 AI 虚拟玩家数据的自动平衡（见 balance.md §12），没有任何真人数据。

- **推送（已实现并验证）**：`ADMIN_TOKEN=$(读 ~/.danmaku/admin_token) python -m tools.balance.push --server http://82.47.146.198 --patch tools/balance/runs/bal7/patch/patch_v7.json`，HTTP 201，`{"version":7,"params":30}`（补丁文件 sha256 前 16 位 `964672d63bb73a07`）。`/api/meta` 的 `patch` 现为 `{version:7,name:"教学改革第 1 版"}`，每日一考 `patchVersion` 随之变为 7（旧每日成绩按规则自动下榜，仍保存在服务器）。推送日志里 `validatedAgainstParamTable:false` 是服务器侧没有参数表校验的标记，本地推送前已按参数表校验。`/api/meta` 不含 configHash（契约没有要求），哈希由本地 Node 核心按 §3.2 顺序算出，并由下面的服务器复算间接印证。
- **服务器复算（已验证）**：`run-bots.mjs --personas control --games-per-bot 1 --tier t2 --no-quit --name-tag B7`，账号 `AI·控场B701`（isBot）：HTTP 200、`verified=true`、击倒数 16/16 一致，runId 98；`GET /api/runs/98` 的回放头 `patchVersion=7`、`configHash=3097576795`（flags 5 含 t2 配方参数）。服务器按自己的 v7 补丁与配方复算并比对 expectedConfigHash，通过才入库。结果文件 `tools/insight/runs/bal7s/recheck-v7.ndjson`。
- **内嵌**：`python -m tools.balance.embed --patch …/patch_v7.json` 写入 `apps/web/src/content/patch.json`（v7，30 个参数）。构建与浏览器验收结果见下一小节。
- **默认路径**：`bash .sprint-logs/check-golden.sh` 46/0（补丁不进默认路径）。
- **线上网页仍是旧版**（没有 v7 内嵌），联网时以服务器补丁为准；单文件部署由集成代理负责。（后续：第 4 波 B 已部署含 v7 的首页。）
- **构建与浏览器验收未运行（等待超时）**：按构建协调规则等待 90 分钟，“第 4 波 A”提交已存在，但 `apps/web/src/content/{index.ts,embedded.json,boss-b1_07630.udnn}`、`apps/web/src/duel/*`、`gallery/*`、`ui/screens/duel-lobby.ts`、`gallery-screen.ts`、`tests/web/{tier-models,boss-model}.mjs` 仍有别的工作流未提交的改动（Boss 模型接入），所以没有运行 `npm run build` 和 `tests/web/patch-v7.mjs`。`patch.json` 已是 v7，下一次构建会自动带上；构建后运行 `node tests/web/patch-v7.mjs`（已写好，**当时尚未运行**，不能写“通过”）。（后续：见下“补丁 v7 构建与浏览器验收补记”，已构建并通过 9 项。）

### 补丁 v7 构建与浏览器验收补记（任务 BAL7S 续，2026-12-09）

上一小节因等待超时没有构建。本次复查：第 4 波 A 提交已存在，apps/、tests/ 下仍有 Boss 模型接入的未提交改动，但文件最后修改在数小时前、无任何进程在写，判断为遗留而非进行中，故未再等待直接构建（构建不修改源码）。构建产物因此包含这些未提交的 Boss 模型接入改动。
- `npm.cmd run build` 成功，单文件 2,503,506 字节。
- `node tests/web/patch-v7.mjs`（离线 file://，已运行）：9 项检查全过——内嵌补丁 v7/30 参数；主菜单显示“教学改革第 1 版”与 v7；离线时更新日志入口不显示（仅联网可见，日志内容离线不可测）；标准模式与每日一考配置哈希均等于 Node 按 §3.2 算出的 v7 哈希，且不同于无补丁哈希；经典模式（?baseline=1）无补丁界面，无补丁 960×720 默认哈希 759189668；无外部请求、无页面错误。
- `bash .sprint-logs/check-golden.sh`：46/0。
- 线上网页仍是旧版，未部署单文件；服务器侧补丁 v7 已生效。数据均来自 AI 虚拟玩家，无真人数据。

### BAL7S 验证补记（AI 虚拟玩家数据，无真人数据）

- 复核：外网 `/api/meta` 补丁 version 7「教学改革第 1 版」；重新 `npm.cmd run build`（2503506 字节）、`tests/web/patch-v7.mjs`（passed，9 项）、`tests/web/w2-online.mjs`（passed）、`npm.cmd run test:browser`（passed，282 项）、`check-golden.sh`（PASS=46 FAIL=0）。
- 再次复算：`run-bots.mjs --personas control --games-per-bot 1 --tier t2 --no-quit --name-tag V7`，账号 `AI·控场V701`，HTTP 200、verified=true、击倒 16/16 一致、runId 100。结果 `tools/insight/runs/bal7s/recheck2-v7.ndjson`。
- 线上网页文件仍为旧版，需集成代理重新部署单文件才会内嵌 v7；构建产物含 Boss 模型接入的未提交改动。

## 第 4 波 B 集成部署（任务 INT6，2026-12-09）

- 集成提交 `6fa6e52`（Boss 模型内嵌、补丁 v7 内嵌、过期测试按 v7 修正）；`node apps/server/deploy/make-release.mjs --require-clean` 打包（gitCommit 6fa6e524…，dirtyServerPaths 0，内嵌 Wasm 与 wasm/ 一致），`bash apps/server/deploy/deploy.sh build/release-server/danmaku-20261209-080914Z.tar.gz`（压缩包 sha256 `e8985187…fc558f02`）。
- 远端：解压并逐文件校验通过；数据库备份 `backup-20261209-080914Z.db`（2445312 字节）；current → `releases/20261209-080914Z`（上一个 `20261209-012714Z`）；回环健康检查第 3 秒通过；本机走外网 `/api/health` 通过。
- 外网核验（已运行）：首页单文件 2503506 字节，sha256 与本机 `build/release/ustc-danmaku-endless.html` 一致（`e2c20e47…`，下载较慢，需放宽超时）；`/api/health` 为 `{"ok":true,…}`；`/api/meta` 的 patch 为 version 7「教学改革第 1 版」，tiers 共 5 项（t0 脚本档 + t1–t4 四个 NN 档），models.student 有 4 个、含 boss 模型。
- 数据均为 AI 虚拟玩家数据，没有真人数据。未运行全量真人试玩；线上新首页 NN Boss 的浏览器端到端仅在本机离线构建上验证。

## 试玩预检与压测（任务 PT，2026-12-09 晚；全部为 isBot 压测账号/AI 虚拟玩家数据，线上没有真人数据）

目的：12-10 晚真人试玩前确认线上（http://82.47.146.198/，同源 http）可用，并估计 20 人规模的峰值负载。三个脚本在 `tools/playtest/`（`preflight.mjs`、`loadtest.mjs`、`human_report.py`，共用 `lib.mjs`/`duel.mjs`）；试玩说明与组织清单见 `playtest-1210.md`。没有改服务器配置，没有部署，没有读取任何密钥；ssh 只用 `systemctl show`、`systemctl is-active`、`/proc/loadavg`、`/proc/meminfo` 读取 danmaku 与 pmrec 的状态和内存。

### 外网预检（`node tools/playtest/preflight.mjs`，已运行，7 项全部通过）

| 项 | 结果 |
|---|---|
| `/api/health` | HTTP 200，运行中，复算排队 0 |
| `/api/meta` | 补丁 v7「教学改革第 1 版」；NN 档位 t1–t4；学生模型 4 个、Boss 模型 1 个；每日一考 2026-12-09（t0，3 名学生） |
| 首页 | 2,503,506 字节（gzip 传输约 1.38 MB），sha256 `e2c20e473f21013d…`；晚些重建本机产物后变为 2,503,891 字节，预检如实报告“与本机 build/release 不一致”（线上仍是 `6fa6e52` 的部署文件，**没有重新部署**，因此线上首页没有本任务新增的联网数据告知，见下） |
| 机器人对局 | 账号 `AI·预检01`（isBot），standard / t2，本地 12–14 击倒、10800 tick，服务器复算 verified=true、击倒一致；上传+复算 4–5 s |
| WS 对决 | create / join / ready→start / dead→result 各约 0.35 s；双方种子与补丁一致；增援 1 条；结果 overtaken |
| VPS | danmaku active（重启 0，内存 46–69 MiB）、pmrec active（PID 313169 不变，内存约 235–256 MiB）；负载 0.4–0.7；可用内存约 1.4 GB |

观察：**首页下载很慢**——本机到 VPS 下载完整首页多次需要约 55–83 s（`fetch` 已自动 gzip，约 18–25 KB/s，应是本机到荷兰的国际链路，不是服务器负载；服务器首字节约 1 s）。同学的校园网到荷兰的速度未知，已在 `playtest-1210.md` 里提醒“首次打开要等”，建议组织者试玩前先用手机流量和校园网各开一次确认。

### 压测（`node tools/playtest/loadtest.mjs`，已运行；结果文件在 `tools/playtest/runs/`）

方法：每轮同时发起 U 个账号各上传一局（NN 各档位、各人格的脚本 AI 完整对局，10800 tick，由本机 Wasm 预先打好）、R 个对决房间（脚本化 WS 客户端）、首页并发请求（前 3 个读完，其余读 256 KiB 后取消，避免占满本机下行而扭曲上传延迟）；全程 ssh 每约 2 s 采样 danmaku 的 CPUUsageNSec（折算为相对 60% 配额）、MemoryCurrent，并每秒读 `/api/health` 的 `verifierPending`；账号 `AI·压测NN`/`AI·对决NN` 均为 isBot，令牌缓存在仓库外 `~/.danmaku/playtest-bots.json`。

**先 2 人规模试跑**（`--uploaders 2 --rooms 1 --static 4 --rounds 1`，`trial-2026-12-09T08-48-12-624Z.json`）：上传 2/2 通过复算（延迟 p50 3.8 s、最大 5.1 s）；对决 1/1；静态 4/4；CPU 峰值 100.5%（2 个采样点，约 4 s）、均值 5.6%；内存峰值 53 MiB；`verifierPending` 最大 2；pmrec 不变。

**再上 20 人规模**（`--uploaders 10 --rooms 5 --static 30 --rounds 2 --duel-accounts`：20 个 isBot 账号 = 10 个上传 + 10 个对决，2 轮，共 20 局上传、10 局对决、30 次首页请求；结果 `full-2026-12-09T09-10-50-756Z.json`，加载约 118 s）：

| 指标 | 结果 |
|---|---|
| 上传复算 | 20/20 通过，击倒数与本地一致；服务器处理延迟 p50 10.6 s、p90 15.1 s、最大 18.3 s（含排队，10 局同时到达）；含限流等待的总时间最大 20.4 s；被 IP 限流 429 共 6 次，客户端按 retry-after 重试后成功 |
| 复算排队 | `verifierPending` 最大 8，**远低于 2 分钟**（最长一局 18 s）；未触发 503 `verifier_busy` |
| danmaku CPU（相对 60% 配额） | 均值 30.4%，峰值 101.9%；56 个采样里 15 个 ≥95%，**最长连续 8 个采样（约 16 s）顶满**，随后回落；10 局复算并发到达时，单个复算线程把 0.6 核配额用满 |
| danmaku 内存 | 59 → 峰值 78.1 MiB（软限 400M 远未触及）；PID 不变，重启 0 |
| `/api/health` 响应 | p50 0.38 s，最大 1.7 s（负载期间仍可响应） |
| 对决 | 10/10（create 0.37 s、join 0.38 s、ready→start 0.73 s、dead→result 0.38 s） |
| 首页 | 30/30，首字节 p50 0.96 s、p90 1.5 s、最大 1.9 s |
| pmrec | 全程 active，PID 313169 与 NRestarts 不变，内存 252.8 → 254.5 MiB；其 CPU（占一个核的百分比）基线均值 11.1%、压测期间均值 16.9%——有上升，但 2 vCPU 共享，且没做空白对照，不能判定因果，也没有任何状态变化 |
| 整机负载 | 1 分钟负载最大 0.88（2 vCPU） |
| 压测后榜单 | 对决真人榜 `entries: []`，机器人榜出现 `AI·对决NN`；真人局数 0（`/api/insight` 的 `humanRuns` 为 0） |

吞吐估算（来自上面的实测，仅是估算）：10 局同时到达约 10–18 s 全部处理完，约合每秒复算 0.6–0.8 局；真人一局通常至少 1–3 分钟，20 人同时在玩时到达速率约每秒 0.1–0.3 局，远低于处理能力。短时 CPU 顶满是并发复算的正常现象，没有造成排队超过 2 分钟，因此**不构成瓶颈**，只有“所有人同一秒结束”的极端情形会让最后一个人等约 20 s。

**真正的瓶颈是按 IP 的限流，而不是 CPU**（同一出口 IP 的所有同学共享）。**本节数字是 2026-12-09 09:33 UTC 部署时的线上值，已被 09:56 UTC 的“试玩网络加固部署”取代，请以下一节为准**：
- 注册：突发 5 个，之后每分钟 1 个（`ipPlayers`）——本次压测账号注册花了约 15 分钟；全班同一出口 NAT 时注册会排队。
- 上传：突发 8 次，之后每 5 秒 1 次（`ipRuns`）；本次 10 个并发上传里有 6 次被 429。
- **对决 WS：同一 IP 同时最多 6 条连接（`config.mjs` 的 `maxWsPerIp: 6`，不是环境变量）= 同时最多 3 个对决房间**。第一次 20 人压测（`full1-ws-limit.*`，`full-2026-12-09T09-03-30-511Z.json`）5 个房间同时开，只有 1 个成功、9 次 WS 连接失败（超限返回 503/429）；改为每批 3 个房间后第二次（`full2-wave-nogap.*`）8/10，两批之间加 2.5 s 间隔后 10/10（等服务器处理关闭）。同学如果在同一个出口 IP 后同时开 4 个以上对决房间，会连不上。

**只写建议，没有改服务器配置**（均需重新部署或改 systemd/环境，建议由用户决定；试玩前不建议临时改动）：
1. 若试玩人数集中在同一出口 IP：把 `apps/server/src/config.mjs` 的 `maxWsPerIp` 从 6 提到 20（环境内存充足，单连接几乎不占资源），`rateLimits.ipPlayers` 的突发从 5 提到 30，`ipRuns` 的突发从 8 提到 20、`refillPerSec` 提到 0.5，并发布新 release。若不改，按 `playtest-1210.md` 的提示让同学错开注册、不要同时开 4 个以上对决房间。
2. CPU 与排队目前不需要调整；保留 `VERIFY_MAX_QUEUE=16` 与 `CPUQuota=60%`。若真人局普遍很长（> 36000 tick），再考虑提高 `VERIFY_TIMEOUT_MS`；本次未涉及。
3. 首页体积：1.38 MB gzip 在慢链路下首开要几十秒；如试玩现场反馈慢，可考虑只做“预先发给同学的离线 HTML”作备选（`demo/` 单文件也能离线玩，但无排行榜与对决）。

### 联网数据告知（`apps/web/src/ui/screens/online-screens.ts`，本地已构建验证，**线上尚未部署**）

核对结果：此前网页联网注册界面没有任何数据告知。已在昵称登记表单下增加一句（只是显示，不改协议与规则；「我的学籍」与「每日一考」共用同一表单）：“联网后会记录你的对局回放与操作统计，用于排行榜复算、平衡与难度推荐；不收集真实身份，昵称请不要用真名。”`tests/web/w2-online.mjs` 新增断言（`[data-ui="net-data-notice"]` 含“回放”“操作统计”“不收集真实身份”）。
验证：`npm.cmd run check` 通过；`npm.cmd run build` 通过（单文件 2,503,891 字节）；`node tests/web/w2-online.mjs` passed（含新断言）；`bash .sprint-logs/check-golden.sh` PASS=46 FAIL=0。
**线上首页仍是旧文件，试玩前需要集成代理/用户批准重新打包部署，同学才会在线上看到这句告知**（后续：2026-12-09 09:56 UTC 的发布已带上，2026-12-10 预检在线上首页中确认）（`?baseline=1` 经典模式不受影响，界面只多一行文字）。

### 真人数据脚本

`.venv/Scripts/python.exe tools/playtest/human_report.py` 对线上运行：导出 164 行，真人 0 局，输出“暂无真人数据”，退出码 0；写出 `docs/final-sprint/playtest/{human-report.md,human-summary.json,human-objective.json,insight-response.json}`。n>0 路径只用“把线上 6 个机器人账号临时改为真人”的合成夹具在临时目录验证过（含 3 张图），并确认 `tools.balance.objective.load_human` 能读 `human-objective.json`（n=9）而 n=0 版本返回 None；**没有真实真人数据验证**。

## 第 6 波集成部署（2026-12-09，北京时间；冻结窗口 12-10 16:00 之前）

- 目的：把联网数据告知句（登记页）带上线；只部署网页与服务器代码，不推送新补丁（线上仍是补丁 v7）。
- 基于提交 `eaec261`：`node apps/server/deploy/make-release.mjs --require-clean`（`dirtyServerPaths` 0，内嵌 Wasm 与复算 Wasm 一致），stamp `20261209-093332Z`，tar sha256 `ccbca87b…2c0e5b`；`deploy.sh`（未加 `--unit`）解压校验通过，备份库 `backup-20261209-093332Z.db`（3,543,040 字节），current 切换，第 3 秒与外网健康检查通过，上一个 release `20261209-080914Z` 可回滚。
- 外网核验：首页 sha256 `b84bb562…dabe0cd` 与本机 `build/release/ustc-danmaku-endless.html` 及发布包 `web/index.html` 一致；`/api/health` 正常；`/api/meta` 补丁 v7「教学改革第 1 版」。
- `node tools/playtest/preflight.mjs`：7 项通过、0 失败（机器人局 runId 168 复算通过；WS 对决正常；danmaku PID 438208 重启 0；pmrec PID 313169 未变）。真人 0 局，机器人局 168。

## 本机备用服务器（2026-12-09，任务 LOCAL）

新增 `tools/playtest/local-server/`（`serve.mjs`、`start.sh`、`start.ps1`、`README.md`）。**没有改动服务器代码、VPS、防火墙；没有部署。**

- 做法：用本机 `build/release` 单文件与 `apps/web/public/wasm` 的 Wasm 启动 `apps/server`（0.0.0.0:8080，`TRUST_PROXY=0`），数据目录 `%USERPROFILE%\.danmaku\local-data`（仓库外，与 VPS 分开），令牌读 `~/.danmaku/admin_token`（经环境变量交给子进程，不打印）；就绪后幂等上传 5 个模型（4 学生 + 1 Boss）、档位、补丁 v7，并打印局域网地址。
- 实测：首次启动“模型新增 5、补丁 v7 已写入”，重启“已有 5、补丁已存在”（幂等）。`/api/meta` 的补丁版本、t0–t4 档位（哈希与混合比例）、学生/Boss 模型哈希与 VPS 逐项相同。
- `node tools/playtest/preflight.mjs --server <地址> --no-ssh`：`http://127.0.0.1:8080` 与 `http://100.64.150.201:8080`（本机唯一非回环 IPv4，WLAN，运营商级 NAT 段）各 6 项全过——首页 2,503,891 字节与本机构建一致，isBot 机器人局上传复算 verified=true（10/14 击倒，约 0.3 s），WS 对决 create/join/start/result 全通且种子与补丁一致。之后停止服务，8080 端口释放，实测产生的本机测试数据目录已删除。
- 观察：实测期间 `apps/server/src/static.mjs` 有其他任务的未提交改动，一度出现正则语法错误导致服务起不来，等其修复后才通过；本任务未触碰该文件。
- 局限：局域网访问只用本机自己的 IP 验证，**没有同学设备从另一台机器验证**；Windows 防火墙入站规则未配置（由用户本人操作），因此外部设备能否连入未验证。`human_report.py` 已有 `--server`/`--out`，无需修改。

## 试玩网络加固（2026-12-09，服务器侧代码，**当时尚未部署**；已由下一节部署）

背景：第 6 波压测显示瓶颈是按 IP 限流（同出口 IP 最多 6 条 WS、注册每分钟 1 个、上传稳态每 5 秒 1 局），同学在校园网同一 NAT 下试玩会大面积 429；首页 2,503,891 字节、gzip 1,381,841 字节，慢链路首开约 37 秒。

改动（`apps/server`，不改任何游戏规则、数值、补丁、C 代码；systemd 的 `MemoryMax=512M`、`CPUQuota=60%` 与全局 `MAX_WS=300`、`MAX_ROOMS`、复算串行/时长/大小上限均未动）：

1. **限流可配置且放宽**：`MAX_WS_PER_IP` 与 `RL_<IP_GENERAL|TOKEN_GENERAL|IP_RUNS|TOKEN_RUNS|IP_PLAYERS|IP_ADMIN_FAIL|IP_WS>_BURST|_PER_SEC` 环境变量（带上下界，越界启动即报错）。默认值：`maxWsPerIp` 6→40；`ipPlayers` 5 / 每分钟 1 → 40 / 每 6 秒 1；`ipRuns` 8 / 每 5 秒 1 → 60 / 每秒 1；`ipWs` 12 / 每 2 秒 1 → 60 / 每秒 2；`ipGeneral` 120 / 20 每秒 → 600 / 100 每秒；`tokenRuns`、`tokenGeneral`、`ipAdminFail` 不变。风险、可接受理由与试玩后收紧办法（只改 `/etc/danmaku/danmaku.env` 并重启）见 `apps/server/deploy/DEPLOY.md` 7.1。
2. **首页预压缩**：`make-release.mjs` 在发布包生成 `web/index.html.br`（brotli 11）与 `index.html.gz`（gzip 9）；`static.mjs` 按 `Accept-Encoding` 优先 br、其次 gzip、否则原文件，带 `Content-Encoding`、`Vary: Accept-Encoding`、按编码区分的 ETag 与 `Content-Length`，HEAD 与 304 同样正确。本机实测当前首页：br 1,312,753 B、gzip 1,381,078 B、原文件 2,503,891 B（br 仅比 gzip 小约 5%，因为体积主要是内嵌 Wasm 的 base64）。
3. **工具**：`tools/playtest/measure-static.mjs`（三种编码的传输字节与耗时 + 带 `If-None-Match` 的 304 耗时，部署前后各测一次）；`tools/playtest/ipload.mjs`（同一 IP 并发注册 + 对决房间 + 上传，不连 VPS）。

验证（本机，非 VPS）：`apps/server` 单元测试 86 项全过（新增 `test/net.test.mjs`：默认值、环境变量覆盖、上下界、30 个注册不 429、br/gzip/identity/HEAD/304）；用发布包起本机服务后，`node tools/playtest/ipload.mjs --accounts 20 --rooms 10 --uploads 10`：20 个注册全 201，10 个对决房间（20 条 WS）同时开 10/10 成功，10 局上传 10/10 复算通过，无 429。**线上仍是旧限流与旧首页，需要集成代理重新打包部署（`--require-clean` 前须先提交）后，再用 `measure-static.mjs --label after` 复测。**（后续：同日 09:56 UTC 部署完成，`measure-static.mjs --label after` 与外网压测均已跑，见下一节。）

## 试玩网络加固部署与外网复测（2026-12-09 09:56–10:02 UTC，任务 INT9；全部为 AI 虚拟玩家数据）

基于提交 `6799a48`：`node apps/server/deploy/make-release.mjs --require-clean`（`dirtyServerPaths 0`，内嵌 Wasm 与复算 Wasm 一致），stamp `20261209-095600Z`，tar sha256 `4b5583a6…ee21815`；`bash apps/server/deploy/deploy.sh …tar.gz`（未加 `--unit`）：解压校验通过，备份库 `backup-20261209-095600Z.db`（3,555,328 字节），current 切换，第 2 秒回环健康与外网健康通过，旧 release `20261208-225730Z` 被保留规则淘汰，上一个 `20261209-093332Z` 可回滚。部署前只读确认 `/etc/danmaku/danmaku.env` 中没有残留 `RL_*` 或 `MAX_WS_PER_IP` 键（只用 `grep -c` 取计数，未读取内容），所以线上使用新默认值。systemd 限额未动。

首页传输（`tools/playtest/measure-static.mjs`，部署前后各一次；本机到荷兰 VPS 链路很慢且抖动大，耗时只作参考）：

| 编码 | 部署前传输字节 | 部署后传输字节 | 部署前耗时 | 部署后耗时 | 304 重新验证（后） |
|---|---|---|---|---|---|
| br | 2,503,891（无 br，退回原文件） | 1,312,753 | 97.6 s | 24.1 s | 645 ms |
| gzip | 1,381,841 | 1,381,078 | 34.0 s | 15.9 s | 657 ms |
| identity | 2,503,891 | 2,503,891 | 27.6 s | 14.0 s | 702 ms |

解压后内容与本机构建一致（true）。304 的 650–700 ms 基本是单次往返延迟。br 比 gzip 只小约 5%，首次打开仍约 1.3 MB，主要靠缓存。

`node tools/playtest/preflight.mjs`：7 项通过、0 失败（机器人局 runId 169 复算通过；WS 对决正常；danmaku PID 453665 重启 0；pmrec PID 313169 未变；真人 0 局）。

同 IP 压测（出口 IP 与此前相同）：
- `loadtest.mjs --label netfix --uploaders 10 --rooms 5 --room-wave 5 --static 4 --static-full 1 --rounds 1 --duel-accounts`：10 局上传 10/10 复算通过，`throttled429` 0；5 个对决房间 5/5 成功（create/join/start/result 约 340–400 ms）；无 429。首次运行在账号准备阶段因 `fetch failed … other side closed` 中断（服务端状态正常，未重启），重跑后通过，原因疑为链路抖动，未查明。
- `ipload.mjs --server http://82.47.146.198 --accounts 10 --rooms 0`：同 IP 连续注册 10 个，全部 201，4.3 s，无 429（此命令误跑了两次，共新增 20 个 `AI·网络NN` isBot 账号，只在机器人榜）。
- 采样：danmaku 内存峰值 58.2 MiB；danmaku 的 CPU 样本最高到配额的 101%（10 局长回放复算同时进行，持续时间短，复算排队 `verifierPending` 最多 10，健康检查 p50 370 ms，无 503），符合“复算是 CPU 瓶颈、配额未放宽”；pmrec 状态 active、PID 313169、重启 0，内存 288.6→289.4 MiB；负载最高 0.82；danmaku 重启 0。
- 压测脚本 `loadtest.mjs` 打印的建议文字仍是旧限流描述（已过时，未修改）。
