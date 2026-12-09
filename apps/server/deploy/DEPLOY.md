# 部署说明：科大弹幕录联机服务器（荷兰 VPS，无域名，同源托管）

状态：**已在荷兰 VPS（82.47.146.198）实际部署并做过外网冒烟**（2026-12-08 22:57 UTC 起运行，北京时间 12-09 06:57）。
每一步的真实命令、输出与回滚办法见 `docs/final-sprint/deploy-log.md`；本文是整理后的做法与以后升级、回滚、撤除的手册。

## 0. 前置约束（必读）

- 这台 VPS 的原有用途与规则以 `VPS_HANDOFF.md`（本机 `C:\Users\jhsly\OneDrive\Desktop\LighterBot\sbot_docs\two_venue\`）为准。
  用户在 2026-12-08 只对“游戏服务器”这一件事放宽限制，前提是不占用太多性能；其余照旧：**不碰 `/opt/sbot`、`/opt/pmrec` 与
  `pmrec.service`**，不读任何密钥/钱包/`.env` 文件，不做任何交易相关操作，不在 VPS 上改代码（本机打包后上传），不装系统软件包。
- SSH：`ssh -i ~/.ssh/sbot_vps -o BatchMode=yes ubuntu@82.47.146.198`。主机指纹 `SHA256:tSNvH9cjzd32L3QhEXdJWLYZMWSPUvZcfG/Oh2/33kI`（ED25519）。
  私钥只使用，不读取、不复制、不打印。脚本一律带 `StrictHostKeyChecking=yes`。
- 只开 **80/tcp（HTTP）**；网页与接口同源，不存在混合内容问题。GitHub Pages 那份是 HTTPS，连不了 HTTP 服务器，定位为离线版。
- 机器 2 vCPU（Xeon E5-2680 v2）/ 2 GB：服务受 systemd 限制（内存 400M 软限/512M 硬限、CPU 60%、Nice 10、IO 低优先级）。

## 1. 布局

| 位置 | 属主/权限 | 内容 |
|---|---|---|
| `/opt/danmaku/node/` | root，只读 | Node v24.19.0 官方 linux-x64 二进制（与本机同版本，按 SHASUMS256.txt 校验） |
| `/opt/danmaku/releases/<YYYYMMDD-HHMMSSZ>/` | root，只读 | 发布包（见第 2 节），每个 release 自带网页与复算 Wasm，回滚时三者一起回退 |
| `/opt/danmaku/current` | root | → 当前 release 的符号链接（升级/回滚只原子地切它） |
| `/opt/danmaku/data/` | danmaku:danmaku 0750 | `danmaku.db`（sqlite WAL）、`backup-<stamp>.db`；服务唯一可写目录 |
| `/etc/danmaku/danmaku.env` | root:root 0600（目录 0700） | 环境变量，含 `ADMIN_TOKEN`；systemd 以 root 读取。模板见 `danmaku.env.example` |
| `/etc/systemd/system/danmaku.service` | root 0644 | 本目录的 `danmaku.service` |
| 用户 `danmaku` | 系统用户，uid 995 | 无登录 shell（`/usr/sbin/nologin`）、无家目录（`/nonexistent`）、无 sudo |
| ufw | — | 只新增 `80/tcp`（含 v6）；22 端口规则未动 |

管理令牌：本机 `C:\Users\jhsly\.danmaku\admin_token`（64 位十六进制，NTFS 权限只给当前用户），VPS 上只在 `/etc/danmaku/danmaku.env`。
不要写进仓库、聊天或日志。

## 2. 本机打包（不在 VPS 上编译）

本机已有构建产物时（`npm.cmd run build` 由构建任务负责；本脚本不构建）：

```bash
node apps/server/deploy/make-release.mjs
# 输出 build/release-server/<stamp>/ 与 build/release-server/danmaku-<stamp>.tar.gz(.sha256)
# 只换服务器代码/脚本、保留已部署的网页与 Wasm：
node apps/server/deploy/make-release.mjs --html build/release-server/<旧stamp>/web/index.html --wasm-dir build/release-server/<旧stamp>/wasm
```

发布包内容（相对路径与仓库一致，服务器按相对路径导入 `packages/shared`）：

```
apps/server/src/**  apps/server/package.json  apps/server/deploy/**
packages/shared/*.mjs
node_modules/ws/**                 唯一运行时依赖，版本须等于 apps/server/package.json（8.23.1）
wasm/demo-core.wasm  wasm/demo-core.mjs    复算核心与胶水（来自 apps/web/public/wasm）
web/index.html                     网页单文件（来自 build/release/ustc-danmaku-endless.html）
RELEASE.json  SHA256SUMS           来源路径、修改时间、sha256、git 提交与未提交改动清单
```

脚本的一致性检查：网页里内嵌的 Wasm 必须与 `wasm/demo-core.wasm` 逐字节相同（同一次构建，否则所有上传都会因复算不符被拒）；
打包前后各算一次来源哈希，期间被别的任务重建就报错；`ws` 版本与锁定一致。

## 3. 首次部署（一次性，已于 2026-12-08 完成）

```bash
SSH="ssh -i ~/.ssh/sbot_vps -o BatchMode=yes -o StrictHostKeyChecking=yes ubuntu@82.47.146.198"
# 3.1 Node：在 VPS 上从 nodejs.org 下载并校验（本机另取一份 SHASUMS256.txt 交叉核对同一行）
$SSH 'mkdir -p /tmp/danmaku-node && cd /tmp/danmaku-node && curl -fsSO https://nodejs.org/dist/v24.19.0/SHASUMS256.txt \
  && curl -fsSO https://nodejs.org/dist/v24.19.0/node-v24.19.0-linux-x64.tar.xz && sha256sum -c --ignore-missing SHASUMS256.txt'
# 3.2 用户与目录、解压 Node
$SSH 'sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin danmaku
  sudo install -d -o root -g root -m 0755 /opt/danmaku /opt/danmaku/node /opt/danmaku/releases
  sudo install -d -o danmaku -g danmaku -m 0750 /opt/danmaku/data
  sudo tar -xJf /tmp/danmaku-node/node-v24.19.0-linux-x64.tar.xz -C /opt/danmaku/node --strip-components=1 --no-same-owner
  sudo chown -R root:root /opt/danmaku/node && sudo chmod -R u=rwX,go=rX /opt/danmaku/node && sudo find /opt/danmaku/node/bin -type f -exec chmod 0755 {} +
  rm -rf /tmp/danmaku-node'
# 3.3 管理令牌：本机生成（不打印），经 ssh 标准输入写入 /etc/danmaku/danmaku.env（root:root 600）
node -e "require('fs').writeFileSync(process.env.USERPROFILE+'/.danmaku/admin_token', require('crypto').randomBytes(32).toString('hex'), {flag:'wx'})"
node -e "<按 danmaku.env.example 组装内容并把 ADMIN_TOKEN= 填为本机令牌>" | $SSH 'sudo install -d -m 0700 /etc/danmaku; sudo sh -c "umask 077; cat > /etc/danmaku/danmaku.env"'
# 3.4 防火墙：只新增 80/tcp
$SSH 'sudo ufw allow 80/tcp && sudo ufw status numbered'
# 3.5 第一个 release：带 --unit 安装并校验单元（systemd-analyze verify）、enable、启动
bash apps/server/deploy/deploy.sh build/release-server/danmaku-<stamp>.tar.gz --unit
```

## 4. 升级（日常）

```bash
node apps/server/deploy/make-release.mjs
bash apps/server/deploy/deploy.sh build/release-server/danmaku-<stamp>.tar.gz          # 单元有改动时加 --unit
node apps/server/deploy/smoke.mjs --server http://82.47.146.198 --html <该 release 的 web/index.html> \
     --token-file "$USERPROFILE/.danmaku/admin_token" --tag <任意字母>                   # 外网冒烟（会注册 2 个 AI 虚拟玩家）
```

`deploy.sh` 的流程（远端动作在 `remote.sh`，经 `ssh ... sudo bash -s` 送达，不在 VPS 上留脚本或改代码）：
本机核对 `.sha256` → scp 到 `/tmp` → 远端再核对 sha256 → 解压到 `releases/.partial-<stamp>`，按包内 `SHA256SUMS` 逐文件校验 →
改为 root 只读后改名为 `releases/<stamp>`（同一 stamp 已存在时：包内清单与现有目录完全一致且现有目录逐文件校验通过才复用，
即“重新部署同一发布包”；不一致则中止）→（`--unit` 时）在临时目录 `systemd-analyze verify` 后安装单元、daemon-reload、enable →
`VACUUM INTO` 备份数据库为 `data/backup-<stamp>.db`（保留最近 5 份）→ 原子切 `current` → 重启 → 30 秒内回环健康检查
（`systemctl is-active` 且 `GET /api/health` 与首页 `GET /` 都成功）→ 失败则把新 release 改名为 `.failed-<stamp>`（只留最近 2 个）并
**自动切回上一个 release 并重启**（重新部署的正是当前版本时不改名、不切换，直接报错）→ 成功则只保留最近 5 个旧 release →
本机再从外网查一次 `/api/health`。远端退出时（成功或失败）都会删掉 `/tmp` 里的上传包。

数据库结构只做追加式变更（`CREATE TABLE IF NOT EXISTS`、`ALTER TABLE ... ADD COLUMN`、`Store._migrate` 的幂等重建），
旧代码能打开新库；若某次升级不满足，发布说明里必须写明，回滚时同时恢复备份（见第 5 节）。

## 5. 回滚

```bash
bash apps/server/deploy/rollback.sh --status          # release 列表、current、服务状态、资源
bash apps/server/deploy/rollback.sh                   # 切到 current 之前最新的 release，重启并健康检查（失败自动切回原版本）
bash apps/server/deploy/rollback.sh 20261208-225730Z  # 切到指定 release
```

需要连数据库一起回退时（只在库结构不兼容时）：

```bash
# ubuntu 用户进不了 0750 的 data 目录，所以全部用绝对路径并以 sudo 执行（不要先 cd，否则 cd 失败会让服务停在 stopped 状态）
$SSH 'D=/opt/danmaku/data; sudo systemctl stop danmaku && sudo -u danmaku cp "$D/backup-<stamp>.db" "$D/danmaku.db" \
  && sudo rm -f "$D/danmaku.db-wal" "$D/danmaku.db-shm"; sudo systemctl start danmaku; systemctl is-active danmaku'
```

## 6. 完全撤除（恢复部署前状态）

```bash
$SSH 'sudo systemctl disable --now danmaku
  sudo rm -f /etc/systemd/system/danmaku.service && sudo systemctl daemon-reload && sudo systemctl reset-failed danmaku 2>/dev/null || true
  sudo ufw delete allow 80/tcp          # 同时删除 v4 与 v6 两条
  sudo rm -rf /opt/danmaku /etc/danmaku  # 先把 /opt/danmaku/data/danmaku.db 拷回本机留档（如需要）
  sudo userdel danmaku; sudo groupdel danmaku 2>/dev/null || true
  sudo ufw status numbered; ls /opt; systemctl is-active pmrec'
```

撤除只涉及上表列出的路径与规则；`/opt/sbot`、`/opt/pmrec`、`pmrec.service`、22 端口规则不在其中。本机令牌目录 `C:\Users\jhsly\.danmaku\` 可一并删除。

## 7. 资源与观察

```bash
$SSH 'systemctl show danmaku -p MemoryCurrent -p MemoryPeak -p CPUUsageNSec -p TasksCurrent -p NRestarts; systemctl is-active pmrec'
$SSH 'sudo journalctl -u danmaku -n 50 --no-pager'
curl -s http://82.47.146.198/api/health     # rssBytes 为进程常驻内存（含共享的 node 二进制页，比 cgroup 的 MemoryCurrent 大）
```

首次部署时的实测（空载、复算时内存/CPU、单局复算耗时、pmrec 对照）记在 `docs/final-sprint/deploy-log.md`。

### 7.1 试玩期限流与收紧办法

按 IP 的限流在试玩期放宽，因为同学可能在校园网同一 NAT 出口后面（几十人共享一个公网 IP）。默认值写在 `apps/server/src/config.mjs`，可用 `/etc/danmaku/danmaku.env` 里的环境变量覆盖（只说明键名，不要读取或贴出该文件现有内容；模板见 `danmaku.env.example` 末尾的注释行）：

| 键 | 默认 | 原值 |
|---|---|---|
| `MAX_WS_PER_IP` | 40 | 6 |
| `RL_IP_PLAYERS_BURST` / `_PER_SEC` | 40 / 1/6（每 6 秒 1 个） | 5 / 1/60 |
| `RL_IP_RUNS_BURST` / `_PER_SEC` | 60 / 1 | 8 / 0.2 |
| `RL_IP_WS_BURST` / `_PER_SEC` | 60 / 2 | 12 / 0.5 |
| `RL_IP_GENERAL_BURST` / `_PER_SEC` | 600 / 100 | 120 / 20 |
| `RL_TOKEN_RUNS_*`、`RL_TOKEN_GENERAL_*`、`RL_IP_ADMIN_FAIL_*` | 未改（8/0.1、120/10、8/1/30） | 同左 |

`_BURST` 为 1..100000 的整数，`_PER_SEC` 为 0.001..100000 的数，`MAX_WS_PER_IP` 为 1..1000；越界或非数字时服务启动即报错（`systemctl status` 可见），不会静默采用。全局上限 `MAX_WS`（300）、`MAX_ROOMS`、复算串行队列与时长/大小上限，以及 systemd 的 `MemoryMax=512M`、`CPUQuota=60%` 都不变。

**风险**：同一 IP 下的恶意脚本可以更快地刷注册（突发 40，之后约每 6 秒 1 个，约每天 1.4 万个）、刷上传（突发 60，之后每秒 1 局）、占满 40 条 WS。**为什么可接受**：试玩期只有两天；复算是串行队列，超过 `VERIFY_MAX_QUEUE`（16）直接 503，不会拖垮机器；全局 WS/房间/请求体上限仍在；按玩家令牌的限流（`tokenRuns` 每令牌突发 8、每 10 秒 1 局）仍约束单个玩家，刷注册得到的新账号也都要先过 IP 注册桶；数据中的非真人账号可事后用管理接口清理。

**试玩后收紧**（只改环境变量并重启，不需要重新部署代码）：在 `/etc/danmaku/danmaku.env` 里加入上表“原值”对应的键（例如 `MAX_WS_PER_IP=6`、`RL_IP_PLAYERS_BURST=5`、`RL_IP_PLAYERS_PER_SEC=0.0166`、`RL_IP_RUNS_BURST=8`、`RL_IP_RUNS_PER_SEC=0.2`、`RL_IP_WS_BURST=12`、`RL_IP_WS_PER_SEC=0.5`、`RL_IP_GENERAL_BURST=120`、`RL_IP_GENERAL_PER_SEC=20`），然后 `sudo systemctl restart danmaku`，再 `node tools/playtest/preflight.mjs` 确认服务正常。

**首页预压缩**：`make-release.mjs` 在发布包 `web/` 下额外生成 `index.html.br`（brotli 质量 11）与 `index.html.gz`（gzip 9），并记入 `RELEASE.json` 与 `SHA256SUMS`；服务器按 `Accept-Encoding` 选用，无需额外配置。部署前后用 `node tools/playtest/measure-static.mjs --label before|after` 各测一次传输字节与耗时。

## 8. 实验室推送补丁、模型与画像（本机执行）

```bash
IP=82.47.146.198; TOKEN="$(cat "$USERPROFILE/.danmaku/admin_token")"   # 不要 echo
curl -X POST http://$IP/api/admin/patches -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @patch7.json
curl -X POST "http://$IP/api/admin/models?role=student&gen=3&name=g3" -H "Authorization: Bearer $TOKEN" --data-binary @student_g3.udnn
curl -X POST http://$IP/api/admin/insight -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @insight.json
curl -X POST http://$IP/api/admin/tiers -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @tiers.json
curl -H "Authorization: Bearer $TOKEN" "http://$IP/api/admin/export?since=0" > export.ndjson
```

补丁版本号不可重复使用、不可改写。线上库里已有冒烟留下的 AI 虚拟玩家数据（`isBot`，昵称前缀 `AI·`），分析时按 `isBot` 分开。

## 9. 禁止事项

- 不碰 `/opt/sbot`、`/opt/pmrec`、`pmrec.service`，不读密钥或钱包文件，不做任何交易相关操作。
- 不给 `danmaku` 用户 sudo 或登录 shell；不放宽单元文件的 `ReadWritePaths`、`InaccessiblePaths` 与资源上限。
- 不在 VPS 上改代码或 `npm install`；本机打包、校验后再上传。不装系统软件包。
- 不把 `ADMIN_TOKEN` 写进仓库、聊天或日志；不为了“先跑起来”关闭复算。
