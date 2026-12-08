# AI 使用与纠错记录

> 只记录真实发生的事件。未发生的事不写，推测不写。

## 一、工具与模型

| 角色 | 工具 | 模型 | 做了什么 |
|---|---|---|---|
| 母代理 | Claude Code | 会话模型 | 规划、拆任务、验收；不写实现 |
| 实现与验证子代理 | Claude Code 子代理 | Claude Sonnet | 按 `docs/final-sprint/CONTRACT.md` 实现功能、编写并运行验证 |
| 机械任务子代理 | Claude Code 子代理 | Claude Haiku | 机械、低风险的批量修改 |
| 交接前的规划阶段 | 另一 AI 会话 | 未记录 | 撰写 `docs/final-sprint/CONTRACT.md` 与 `docs/final-sprint/HANDOFF.md` |

## 二、纠错记录

| 日期 | 任务 | 问题 | 发现方式 | 修正 |
|---|---|---|---|---|
| 2026-12-09 | W0 集成准备（验证并修复） | 实现代理自报“许可证扫描未因 ws 失败，无需修改”，但 `build-standalone.mjs`、`package-web.ps1` 与 `monorepo-smoke.mjs` 都是遍历锁文件全部非 dev 依赖，新增的服务器依赖 `ws` 的许可证被写进了网页单文件的第三方声明（仓库内 `build/release` 产物 1201175 字节里出现 `=== node_modules/ws 8.23.1 ===`），而 ws 并不随网页分发 | 验证代理检查产物中的 `=== node_modules/…===` 标题，与基线 `demo/ustc-danmaku.html` 的 12 项对比，多出 ws | 三处改为只收 `apps/web` 工作区运行时依赖闭包（按 npm 提升规则解析锁文件）；重建后声明回到 12 项，体积 1199959 字节；`test:monorepo` 新增“声明中不含 ws”断言 |
| 2026-12-09 | W0 集成准备（验证并修复） | 实现代理把 `test:monorepo` 的 1 项红灯归为“启动器 fixture 环境问题”，但没有验证 | 验证代理在当前 shell 看到环境变量 `NoDefaultCurrentDirectoryInExePath=1`，使 cmd 不在当前目录查找 `Start-Web-Demo.bat`；取消该变量后重跑 | 不改代码：`env -u NoDefaultCurrentDirectoryInExePath npm.cmd run test:monorepo` 73 项全过。后续在本沙箱跑该测试需取消此变量 |
