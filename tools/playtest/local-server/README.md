# 本机备用服务器

用途：同学和你在同一局域网（宿舍楼/教室 Wi-Fi），或 VPS（荷兰）访问太慢/故障时，用这台 Windows 电脑临时当游戏服务器。
本机服务器是**独立的一套**：自己的数据库、自己的排行榜，与 VPS 互不相通。

## 启动

前提：仓库根已执行过 `npm.cmd run build`（需要 `build/release/ustc-danmaku-endless.html` 与 `apps/web/public/wasm/demo-core.{wasm,mjs}`），且存在 `~/.danmaku/admin_token`（与 VPS 同一个令牌文件，只读取，不打印）。

```bash
# Git Bash
bash tools/playtest/local-server/start.sh [--port 8080] [--data-dir 目录] [--no-provision]
# PowerShell 5.1
powershell -File tools/playtest/local-server/start.ps1 [-Port 8080] [-DataDir 目录] [-NoProvision]
```

两个脚本都只是调用 `serve.mjs`。启动后它会：

1. 以子进程启动 `apps/server`（监听 `0.0.0.0:<端口>`，`TRUST_PROXY=0`，同源托管本机 `build/release` 单文件，复算用本机同一份 Wasm）。
2. 幂等地经管理接口写入：`apps/web/src/content/models/` 下 4 个学生模型和 1 个 Boss 模型、`tiers.json` 档位、`patch.json`（当前补丁 v7），使 `/api/meta` 与 VPS 一致。重复启动不会重复入库（模型按哈希去重，补丁已存在视为成功）。
3. 打印本机局域网 IPv4 列表和“同学请打开 `http://<IP>:<端口>/`”。选和同学同一网段的那个地址（通常是 Wi-Fi 网卡；`169.254.*` 是链路本地地址，一般不可用；`100.64.*` 是运营商级 NAT，同学通常到不了）。
4. 按 Ctrl+C 停止；关闭窗口等同停止。

数据目录默认 `%USERPROFILE%\.danmaku\local-data`（仓库外，与 VPS 数据分开）。想清空本机数据，停服务后删除该目录即可（仅限这个目录）。

## Windows 防火墙（需要用户本人操作）

同学从局域网访问前，Windows 需要允许入站 TCP 8080（或你指定的端口）。**本任务和这些脚本都不会修改防火墙。**
首次用 node 监听 0.0.0.0 时 Windows 通常会弹“允许访问”对话框，勾选“专用网络”即可；若没有弹窗或同学连不上，在“管理员 PowerShell”里自行添加规则，例如：

```powershell
New-NetFirewallRule -DisplayName "danmaku-local-8080" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private
```

试玩结束后可 `Remove-NetFirewallRule -DisplayName "danmaku-local-8080"` 删除。网络类型是“公用”时要先在系统设置里改成“专用”，或自行评估后把 `-Profile` 改为 `Any`（不推荐）。部分校园网/宿舍 Wi-Fi 开了“客户端隔离”，同学之间互相访问不了，这种情况只能走 VPS。

## 导出真人数据

本机服务器用同一令牌，导出接口与 VPS 一致。`tools/playtest/human_report.py` 已有 `--server` 与 `--out` 参数，**不需要改它**：

```bash
.venv/Scripts/python.exe tools/playtest/human_report.py --server http://127.0.0.1:8080 --out docs/final-sprint/playtest-local
```

务必加 `--out`（默认 `docs/final-sprint/playtest/` 属于 VPS 那批数据，不加会被覆盖）。VPS 与本机两份数据**分别分析、分别标注来源**；合并分析前先各自导出 NDJSON，再自行合并并标注 `source`。

## 已知限制

- 单台笔记本：睡眠、合盖、断网都会中断；请在电源设置里暂时关闭睡眠，并保持插电。
- 同学共用局域网出口时各自有独立 IP，限流（按 IP）不会像 VPS 后面共用 NAT 那样集中；但对决 WS 仍是每 IP 最多 6 条。
- 服务器是 http，没有 https；同学的浏览器若强制 https 会打不开。
- 本机跑服务器会占用 CPU（复算为单线程）；不要同时跑训练或自适应迭代中的大负载，否则复算变慢。
