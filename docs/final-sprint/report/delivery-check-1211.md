# 交付核验（2026-12-11）：可联机版本与离线单文件

只读核验，未改游戏代码、未重建交付物、未部署、未发布 Pages、未改 VPS。核验时间为 2026-12-11 11:16–11:43（北京时间，UTC+8）。

## 1. 在线地址

- 可联机版本：<http://82.47.146.198/>（荷兰 VPS，网页与接口同源；只开 80/tcp，**http，不是 https**，无域名）。
- GitHub Pages（<https://cheng-xiu.github.io/ustc-danmaku/>）是 HTTPS 页面，连不上上述 http 服务器，只能当离线版玩；本次未发布、未核验 Pages 内容。

## 2. 外网预检（`node tools/playtest/preflight.mjs`，默认目标 VPS）

11:16:33–11:17:20 运行，7 项中 6 项通过；VPS 状态一项因 ssh 超时失败，11:38 和 11:42 重试成功（见下表最后一行）。JSON 输出在本机 `.sprint-logs/preflight-1211.json`（不入库）。

| 项目 | 结果 | 详情 |
|---|---|---|
| `/api/health` | 通过 | HTTP 200，660 ms；已运行 148,783 s（约 41 h）；RSS 89.3 MiB；对决房间 0；复算排队 0 |
| `/api/meta` | 通过 | 补丁 v7「教学改革第 1 版」；NN 档位 t1–t4 齐全；学生模型 4 个、Boss 模型 1 个；当日「每日一考」2026-12-11 已生成（t0 档，3 名学生） |
| 首页 | 通过 | HTTP 200，2,503,891 字节，13.8 s；sha256 与本机 `build/release` 一致（见第 3 节） |
| 机器人对局上传复算 | 通过 | 账号 `AI·预检01`（isBot），standard/t2：本地 10 击倒、10,800 tick；服务器 `verified=true`，击倒 10，runId 181，上传+复算 4.0 s |
| WS 对决房间 | 通过 | create 287 ms、join 292 ms、ready→start 1,513 ms、dead→result 334 ms；双方种子与补丁一致；结果 bothDead |
| VPS 状态（ssh 只读） | 预检中失败，重试通过 | 11:17 那次 ssh 在密钥交换阶段超时，HTTP 各项不受影响；11:38 重试 `systemctl is-active` 两个服务都是 active；11:42 用同一采样函数读到 danmaku active（PID 453665，重启 0，内存 38.1 MiB、峰值 58.2 MiB），pmrec active（重启 0，299.7 MiB），负载 0.22/0.17/0.16，可用内存 1,395 MiB |
| 真人数据现状（仅信息） | — | 真人玩家 0，真人局 0；机器人局 181（含本次预检局，计入机器人，不进真人数据） |

结论：截至 11:43，线上服务可用于试玩：健康检查、元数据、首页、上传复算和实时对决都实测通过。ssh 只是运维旁路，那一次失败属于偶发网络问题，不影响玩家访问；开场前建议再跑一次预检。

## 3. 线上首页与本机交付物一致性

| 文件 | 字节 | sha256 |
|---|---|---|
| 线上 `http://82.47.146.198/`（11:28 用 curl 另取一次，`content-length: 2503891`） | 2,503,891 | `b84bb56267f59c888e49bb27c3a45be0ba35a3e6dac7d2bc863ce47a9dabe0cd` |
| `demo/ustc-danmaku.html`（已提交，最近一次变更为 e558d06，12-09） | 2,503,891 | `b84bb56267f59c888e49bb27c3a45be0ba35a3e6dac7d2bc863ce47a9dabe0cd` |
| `build/release/ustc-danmaku-endless.html`（12-09 23:44 构建） | 2,503,891 | `b84bb56267f59c888e49bb27c3a45be0ba35a3e6dac7d2bc863ce47a9dabe0cd` |

三者逐字节一致；工作树中 `demo/` 无未提交改动。

## 4. 离线单文件

- 文件：`demo/ustc-danmaku.html`，2,503,891 字节，sha256 同上。配置 v6、ABI v5（经典规则），C 核心以 Wasm 内嵌，学生／Boss 模型与档位表也内嵌在文件中。
- 静态检查：没有引用外部 http(s) 的 `<script>`、`<link>` 或 `<img>`。按 `apps/web/src/net/config.ts` 的规则，以 `file://` 打开且没有 `?server=` 时不联网、不发请求。
- 本次实测：`node tests/web/aim-browser-smoke.mjs demo/ustc-danmaku.html` 用 Chromium 158 以 `file://` 直接打开这个文件，282 项检查、15 次出招全部通过，`errors` 为空，`externalRequests` 为空，用时 29.6 s。报告写在 `build/web-validation/v6-aim-browser-smoke.json`，该目录被 git 忽略。
- 既有记录：12-09 全量回归（提交 e558d06）中，同一字节的 `build/release` 文件通过 browser 282、endless 18 项和 mobile 测试。
- 结论：把文件复制到本地后，可用 Chromium 内核浏览器双击离线运行。本次没有在实体手机或其他浏览器上做人工试玩；离线时没有排行榜、每日挑战和联机对决，这些功能需要打开上面的 http 地址。

## 5. 已知限制

- **http，不是 https**：浏览器会显示“不安全”；从 HTTPS 页面（含 GitHub Pages）无法连这个服务器。
- **真人数据为 0**：截至 12-11 10:12 的快照（`docs/final-sprint/playtest/human-report.md`）和本次 11:17 的 `/api/insight` 都显示真人 0 局。所有训练、平衡和对局数字都来自 AI 虚拟玩家（isBot），不能当作真人结论；`figures/human-*.png` 是占位图或机器人数据图，不能使用。
- 国际链路：本次首页下载 3.5–13.8 s（2.5 MB），早先实测有约 20 KB/s 的慢情况；可以退到本机备用服务器（`docs/final-sprint/playtest-1210.md`），12-10 已实测 6/6 通过，本次未重测。
- 经济系统 v2（技能递增费）只在 `feat/econ-v2` 分支实现，默认关闭，线上和本交付物都没有启用；第二轮对称价格表实验未完成。
- 本次没有核验 GitHub Pages 的当前内容，也没有重跑全量 `npm test`。
