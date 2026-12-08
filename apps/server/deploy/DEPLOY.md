# 部署说明：科大弹幕录联机服务器（荷兰 VPS，无域名，同源托管）

状态标注：本文是**规划与模板**，没有在任何服务器上执行过。写本文时没有连接任何服务器；
所有命令都未经实机验证，首次部署必须逐步执行并核对输出。

## 0. 前置约束（必读）

- 这台 VPS 的原有用途与规则以 `VPS_HANDOFF.md` 为准。用户在 2026-12-08 只对“游戏服务器”这一件事放宽了
  “只跑交易程序、只开 22 端口”的限制；其余规则照旧：**不碰 `/opt/sbot`**、不读任何密钥或钱包文件、
  不做与交易有关的操作、不在 VPS 上改代码（本机构建好再上传）。
- 私钥只使用、不读取、不复制、不打印。
- 机器只有 2 核 2 GB：服务受 systemd 限制（内存 512 MB 上限、CPU 60%、低优先级）。
- 没有域名：只开 **80 端口（HTTP）**，由本服务同源托管网页，因此不存在混合内容问题。
  GitHub Pages 那份是 HTTPS，浏览器不允许它连接 HTTP 服务器，定位为离线版。

## 1. 本机准备发布包（不在 VPS 上编译）

在本机仓库根：

```bash
npm.cmd run build                       # 生成 build/release/ustc-danmaku-endless.html
# 下载与 VPS 同架构的 Node 官方二进制（先确认 VPS 架构：uname -m，一般为 x86_64 → linux-x64）
# 例：https://nodejs.org/dist/v24.19.0/node-v24.19.0-linux-x64.tar.xz 以及同目录 SHASUMS256.txt
sha256sum -c --ignore-missing SHASUMS256.txt   # 校验压缩包
```

打包目录结构（`<版本>` 用日期时间，如 `20261210-1530`）：

```
release-<版本>/
  apps/server/src/**          服务器源码
  apps/server/package.json
  apps/server/deploy/**       本目录（便于现场查阅）
  packages/shared/**          回放/扩展状态/coreSetup 共用模块（服务器在启动与复算时按相对路径导入，缺了会启动失败）
  build/release/ustc-danmaku-endless.html
  node_modules/ws/**          从本机根 node_modules 拷贝（ws 是纯 JS，无原生依赖）
```

`node_modules/ws` 需与 `apps/server/package.json` 锁定的版本一致（当前 8.23.1）。
`demo-core.wasm` 与同一次构建的胶水 `demo-core.mjs`（成绩复算用，与网页里内嵌的是同一份；本机构建产物在
`apps/web/public/wasm/`）单独上传到数据目录，见第 4 步。两者必须与发布的网页同一次构建，否则所有上传都会因配置哈希或复算结果不符被拒。

## 2. 在 VPS 上创建用户与目录（需要有 sudo 的管理员账号，仅此一次）

```bash
sudo useradd --system --home-dir /opt/danmaku --shell /usr/sbin/nologin danmaku   # 无 sudo、无登录
sudo mkdir -p /opt/danmaku/releases /opt/danmaku/data
sudo chown -R root:root /opt/danmaku
sudo chown danmaku:danmaku /opt/danmaku/data
sudo chmod 750 /opt/danmaku/data
```

## 3. 安装 Node 官方二进制（不动系统包）

```bash
cd /tmp && tar -xJf node-v24.19.0-linux-x64.tar.xz
sudo mv node-v24.19.0-linux-x64 /opt/danmaku/node
/opt/danmaku/node/bin/node -v          # 期望 v24.19.0；要求 ≥ 22.13（node:sqlite 无需实验标志）
```

## 4. 上传发布包并切换版本

```bash
# 上传（scp/rsync 均可）到 /tmp/release-<版本>.tar.gz，然后：
sudo mkdir /opt/danmaku/releases/<版本>
sudo tar -xzf /tmp/release-<版本>.tar.gz -C /opt/danmaku/releases/<版本>
sudo chown -R root:root /opt/danmaku/releases/<版本>
sudo ln -sfn /opt/danmaku/releases/<版本> /opt/danmaku/current
# 成绩复算用的 Wasm 与胶水（与网页同一次构建的 demo-core.wasm / demo-core.mjs）放进数据目录：
sudo install -o danmaku -g danmaku -m 0640 demo-core.wasm /opt/danmaku/data/demo-core.wasm
sudo install -o danmaku -g danmaku -m 0640 demo-core.mjs  /opt/danmaku/data/demo-core.mjs
```

环境变量文件：

```bash
sudo cp /opt/danmaku/current/apps/server/deploy/danmaku.env.example /opt/danmaku/danmaku.env
sudo sh -c 'echo "ADMIN_TOKEN=$(openssl rand -hex 32)" >> /opt/danmaku/danmaku.env'   # 然后手动删去空的那一行
sudo chown root:danmaku /opt/danmaku/danmaku.env && sudo chmod 0640 /opt/danmaku/danmaku.env
```

管理令牌只在这台机器与实验室本机保存，不要写进仓库或聊天记录。

## 5. 安装并启动服务

```bash
sudo cp /opt/danmaku/current/apps/server/deploy/danmaku.service /etc/systemd/system/danmaku.service
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/danmaku.service    # 检查单元文件
sudo systemctl enable --now danmaku
sudo systemctl status danmaku --no-pager
journalctl -u danmaku -n 50 --no-pager
```

单元文件里的资源与沙箱：`MemoryMax=512M`、`CPUQuota=60%`、`Nice=10`、`NoNewPrivileges`、
`ProtectSystem=strict`、`ProtectHome`、`PrivateTmp`、只有 `/opt/danmaku/data` 可写、
仅保留 `CAP_NET_BIND_SERVICE`（非 root 绑定 80 端口）。

## 6. 防火墙：只新增 80 端口

先**查看**现有规则再追加，不要修改或删除任何已有规则（尤其是 22 端口）：

```bash
sudo ufw status verbose                 # 或 sudo nft list ruleset / sudo iptables -S，视 VPS 实际使用的防火墙而定
sudo ufw allow 80/tcp                   # 仅此一条；若不用 ufw，请按现有防火墙的写法只追加 80/tcp
```

云厂商控制台若另有安全组，也需放行 80/tcp。

## 7. 部署后冒烟（外网，从本机执行）

```bash
IP=<VPS 的 IP>
curl -s http://$IP/api/health            # {"ok":true,...,"rssBytes":...}
curl -s http://$IP/api/meta
curl -s -o /dev/null -w "%{http_code}\n" http://$IP/        # 200，网页
curl -s -o /dev/null -w "%{http_code}\n" http://$IP/api/admin/export    # 403（无令牌）
```

然后在浏览器打开 `http://<IP>/`：注册昵称、玩一局每日一考并上传、查榜；两个浏览器窗口测一次对决握手。
数据目录里缺 `demo-core.wasm` / `demo-core.mjs` 时 `POST /api/runs` 返回 503 `verifier_unavailable`——这是有意的，
不会信任客户端自报成绩；`journalctl` 里没有该错误的细节时，检查两个文件的路径与权限。

记录给用户看的资源占用：

```bash
systemctl show danmaku -p MemoryCurrent -p CPUUsageNSec -p NRestarts
sudo systemd-cgtop -n 1 --depth=1 | head
curl -s http://$IP/api/health            # rssBytes 为进程常驻内存
```

## 8. 实验室推送补丁、模型与画像（本机执行）

```bash
TOKEN=<ADMIN_TOKEN>
curl -X POST http://$IP/api/admin/patches -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @patch7.json
curl -X POST "http://$IP/api/admin/models?role=student&gen=3&name=g3" -H "Authorization: Bearer $TOKEN" --data-binary @student_g3.udnn
curl -X POST http://$IP/api/admin/insight -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @insight.json
# 把已上传的学生模型挂到档位（契约 §6.1）：{"tiers":[{"id":"t2","studentModelHash":<模型哈希>,"mixPermille":500}]}
curl -X POST http://$IP/api/admin/tiers -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @tiers.json
curl -H "Authorization: Bearer $TOKEN" "http://$IP/api/admin/export?since=0" > export.ndjson
```

补丁版本号不可重复使用、不可改写（需要修正就发新版本号）。

## 9. 升级与回滚

升级：重复第 1、4 步得到新版本目录，然后：

```bash
# 升级前备份数据库（服务运行中也安全，VACUUM INTO 产生一致快照）
sudo -u danmaku /opt/danmaku/node/bin/node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/opt/danmaku/data/danmaku.db');d.exec(\"VACUUM INTO '/opt/danmaku/data/backup-$(date +%Y%m%d%H%M).db'\")"
sudo ln -sfn /opt/danmaku/releases/<新版本> /opt/danmaku/current
sudo systemctl restart danmaku
curl -s http://$IP/api/health
```

**回滚**：

```bash
sudo ln -sfn /opt/danmaku/releases/<上一个版本> /opt/danmaku/current
sudo systemctl restart danmaku
curl -s http://$IP/api/health
```

数据库结构只做追加式变更（`CREATE TABLE IF NOT EXISTS`，以及 S2 新增的 `ALTER TABLE runs ADD COLUMN rules_key`），旧版本代码可以打开新版本写过的数据库；
若某次升级不满足这一点，会在发布说明里明确写出，并要求回滚时同时恢复 `backup-*.db`
（先 `systemctl stop danmaku`，把备份文件复制为 `danmaku.db` 并删除同目录的 `danmaku.db-wal`、`danmaku.db-shm`，再启动）。

彻底停用：`sudo systemctl disable --now danmaku`；防火墙里把新增的 80/tcp 规则删掉即可恢复原状。

## 10. 禁止事项

- 不要碰 `/opt/sbot`，不读密钥或钱包文件，不做任何交易相关操作。
- 不要给 `danmaku` 用户 sudo 或登录 shell；不要放宽单元文件的 `ReadWritePaths`。
- 不要在 VPS 上改代码或 `npm install`；本机构建、校验后再上传。
- 不要把 `ADMIN_TOKEN` 写进仓库、聊天或日志。
- 不要为了“先让它跑起来”关闭复算（没有信任客户端的开关，也不应添加）。
