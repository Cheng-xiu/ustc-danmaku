# 《科大弹幕录：绩点保卫战》最终报告初稿

> **格式待用户确认。** 教师对报告页数、视频时长和代码提交方式的要求还没有转述过来。本稿暂按早期规划包的口径起草：正文讲亮点，不超过 2 页；各人贡献另占 1 页；其余全部进附录；宣传视频 60–120 秒（分镜见 `video-storyboard.md`）。拿到教师要求后再压缩或调整结构。
>
> **写作约定（定稿时删除本框）**
> - 每个数字后面的〔 〕写着证据路径。证据优先用 `docs/final-sprint/evidence/` 下的路径。
> - 标“**待归档**”：只有 `tools/…/runs/` 路径，尚未复制进 `evidence/`（目前只有 live-lab）。
> - 所有对局数字都来自 **AI 虚拟玩家**（学生策略、Boss 策略、脚本 Boss、脚本学生、isBot 机器人）。**截至 2026-12-09 真人对局 0 局。** 真人数据单独成节（附录 F），目前全是占位。
> - 数字核对脚本：`tools/report/check_report_numbers.py`（119 条断言，对 evidence/runs 文件逐条核对）。
> - 状态用词沿用 `AGENTS.md`：规划 / 已实现 / 已验证。

---

## 1. 一句话

玩家扮演 Boss 教授，用四招“绩点弹幕”围剿会躲、会反击的学生。学生 AI 与 Boss AI 都已用强化学习训练完（对手是脚本 Boss、脚本学生与历史检查点，**不是**双方同时自博弈）；游戏据此打出第一版平衡补丁 v7 并已上线；自适应迭代闭环已实现并跑满 3 轮，因振荡自行停止（v9 未发布，不据此宣称有效）；第三环（隐式行为识别）只在 AI 虚拟玩家上演练。我们把这三件事合称“三重自迭代”。

## 2. 亮点（9 条，每条数字带证据）

1. **联机已上线（已实现，本机与外网冒烟已验证）**：按住 1–4 预瞄、松手发射；清波后 3→…→8 人；12 个强化；每日一考、内卷对决、AI 图鉴、新手引导。荷兰 VPS 服务器用同一份 Wasm 复算：线上 t1–t4 逐档复算 18/18、17/17、17/17、14/14 击倒一致，80 局灌数复算 80/80；danmaku 进程内存峰值 70.3 MiB，CPU 窗口最高 41% 配额；pmrec 服务未受影响〔`docs/final-sprint/deploy-log.md` §13.1–13.2〕。
2. **第一环：学生被训练出来（已验证）**：每局被击倒数从训练前的 60.81 降到第 1960 次更新的 1.47〔`docs/final-sprint/evidence/train/student-s1/log.csv` 第 0、1960 次 `eval_kills`〕。挑出 4 个学生检查点做 t1–t4 四档，已挂入档位并提交（`286645c`）。
3. **Boss 训练完成（已验证，部署路径）**：阶段一 1,000,079,360 环境步、7,630 次更新。终模型 `boss_07630` 对 t0–t4 每分钟击倒 24.30 / 12.89 / 10.89 / 7.89 / 5.89；Boss 3 分钟内被击倒 15 / 3 / 12 / 19 / 36 局（各 64 局）〔`docs/final-sprint/evidence/train/boss-final/tables.md`〕。**注意**：击倒效率随学生档位下降，但 Boss 死亡局数不单调（t1 仅 3/64，t4 为 36/64），不能写成“学生越强 Boss 越难赢”。
4. **AI 的套路（数据支撑，不写“最优”）**：全部 7 个 NN Boss 检查点 × t0–t4 × 三种口径，桃李苑与金矿的接受次数都是 0，只用课表 + 淋浴。部署路径终模型对 t1–t3 课表占能量 84% / 93% / 92%，对 t0 淋浴占 83%〔`boss-final/tables.md`〕。我们没有用奖励项或强制轮换掩盖它，而是当作平衡线索交给第二环。
5. **第二环 v7（已验证显著；有局限）**：留出 128 个种子（3900001 起），目标函数 0.6199 → 0.3568，差值 −0.2631，95% 区间 [−0.2752, −0.2499]；四招能量占比 6.7 / 31.0 / 44.2 / 18.0% → 27.0 / 27.0 / 25.5 / 20.5%（桃李苑 / 课表 / 金矿 / 淋浴）；失衡指数 0.342 → 0.136〔`docs/final-sprint/evidence/balance/v7/evidence_v7.json`；图 `figures/balance-v7-before-after.png`〕。**局限**：均衡主要来自脚本 Boss；NN Boss 在 v7 下仍只用课表 + 淋浴〔`figures/balance-v7-nn-vs-script.png`〕。Boss 死亡率下降（t2 13.1% → 5.0%，t4 54.9% → 16.4%，混合池 29.8% → 13.9%），即整体 Boss 更难赢〔`evidence/balance/v7/holdout.json`〕。NN Boss 对 t2 / t4 的有效不同局仅 36 与 16（共 128 种子）〔`evidence/balance/bal7/ess_v7.json`〕。
6. **自适应迭代闭环（已实现，3 轮后自行停止；结论诚实）**：Boss 在补丁下续训 → 评估 → 收敛判定 → 信赖域搜索（±25%）→ 留出把关（128 种子、成对自助法、Bonferroni）→ 有效样本闸门 → 出补丁，单元测试 165 项通过〔`docs/final-sprint/balance-adaptive.md` §11、§15〕。`adapt-main`（起点 v7）三轮 NN 失衡指数 0.7153 → 0.8127 → 0.6227，混合池 0.1518 → 0.1691 → 0.1096，没有单调下降；第 3 轮因参数振荡（`oscillating`）停止，v9 未发布〔`docs/final-sprint/evidence/balance/adapt-main/`〕。**不得据此宣称“自适应有效”**；默认不自动发布补丁（`auto_ship=false`）。
7. **一次差点被放行的僵局（已定位、已加闸门；负责任的失败样本）**：第 2 轮在 t4 部署只有 0.67 击倒/分、64 局同一种结果时，留出判据仍然通过——因为留出只看目标函数，不看有效样本。追查确认是确定性死锁：144 个种子逐字段同签名（击倒 2、3 人上场、Boss 未受伤、无强化）；机制是首波最后一名学生恰好落在课表弹道的离散空档，课表每局 1218 发只中 4 发（0.33%，正常 2.93%），`all_down` 永假，下一波永不开始。它不是某一招被改坏：v7 下同一 Boss 正常（4.87 击倒/分、25 种），v8 下另一 Boss 不锁，只有 r02 × v8 精确参数才锁，且要同时换上课表与淋浴两招才复现；`course.lane_spread_px` 129 锁、130 解、131–132 又锁、133 与 141 解——一格之差就能开锁，说明不能靠挪参数当修复〔`docs/final-sprint/evidence/train/stalemate-matrix/`、`evidence/train/stalemate-fix/summary.json`〕。已加**有效样本闸门**（每档不同结果 ≥ 8、t4 ≥ 1.0 击倒/分、t4 Boss 死亡率 ≤ 0.7），并用真实回放验证：第 2 轮被拒（distinct=1、0.667/分），第 1、3 轮通过；候选 `v8b` 只改 lane 129→141，3 分钟口径 18 种 / 4.54 击倒/分，30 分钟 57 种 / 5.10 击倒/分 / 64 局全部击倒 Boss / 0 局截断，另两个种子族也无锁死。**闸门是过滤器不是修复**：给核心 C 层的波加超时兜底属规则变更，未做、待批准；部署与训练环境在 v8 上仍有 8.1 倍分叉，根因未定。
8. **第三环（管线已实现，仅 AI 虚拟玩家）**：13 维特征全部来自服务器复算，不用问卷；k-means + 隐式 ALS 先验 + 汤普森采样。32 个机器人 384 局演练，k = 5，轮廓系数 0.268 / 0.310 / 0.323，匈牙利准确率 0.599（上限 0.625）；汤普森（ALS 先验）累计遗憾 354.3，随机 1135.3，平坦先验 396.1〔`docs/final-sprint/evidence/insight/dryrun/cluster.json`、`bandit.json`〕。线上档位版质量下降（匈牙利 0.518，RMSE 0.320，最佳臂 3/8），**live-lab 待归档**〔`insight.md` §8.1〕。
9. **新手默认档位（已实现，阈值来自 AI 评估，真人需重新校准）**：首局推 t0，之后按最近 3 局击倒 / 存活升降（升：击倒中位 ≥ 8 且存活 ≥ 90 秒；降：击倒 < 1.5 或存活 < 45 秒）；服务器冷启动只推 t0。依据 casual 脚本 Boss 的每分钟击倒：t0 20.86、t1 6.04、t2 0.69、t3 0.54、t4 0.45〔`CONTRACT.md` 第 4 次修订第 1 条；`docs/final-sprint/evidence/train/tiers/tables.md`〕。已重新部署，冷启动核验返回 t0〔`deploy-log.md` §14〕。

正文配图只选 4 张：`balance-v7-before-after.png`、`train-boss-v7-fresh-abandon.png`、`insight_bot_confusion.png`、`three-loops.png`（均在 `docs/final-sprint/figures/`）。

## 3. 玩法与技术（摘要）

- **角色反转**：玩家控制 Boss，WASD 走位、鼠标瞄准；按住 1–4 预瞄、松手发射、Space 取消〔`AGENTS.md` 2026-10-07 记录〕。手机自动切换为左侧摇杆 + 右侧选招转盘〔`docs/mobile-controls.md`〕。
- **四招**：桃李苑·绿色圆圈好辣、选课系统·课表华容道、一教金矿·绩点淘金、期末总评·绩点淋浴（局内简称桃李苑、课表、金矿、淋浴），费用 25 / 50 / 20 / 100，共享能量与冷却〔`AGENTS.md`；`docs/web-balance-findings-v5.md`〕。
- **无尽模式**：清波后预告 120 tick，再依次派 3→4→5→6→7→8 人，之后每波 8 人；只有 Boss 死亡才结束。GPA 只由累计击倒数 n 决定：`floor(430·n/(n+20))/100`〔`AGENTS.md`；`docs/demo-rules.md`〕。
- **肉鸽强化（已实现）**：波间三选一，共 12 个强化〔`docs/final-sprint/CONTRACT.md` §3.1、§3.4〕。
- **模式（已实现）**：经典（`?baseline=1`，原规则）、标准、每日一考、内卷对决、AI 图鉴、30 秒新手引导〔`CONTRACT.md` §6〕。
- **学生档位**：第0届·旁听生（脚本学生）、大一新生、普通班、学霸班、卷王班〔`CONTRACT.md` §6.1〕。t1–t4 训练模型已挂入并内嵌（`286645c`）〔`apps/web/src/content/tiers.json`〕。
- **一份纯 C 核心，三处运行**：`packages/core` 是唯一规则实现，`sources.txt` 列 23 个 C/AI 源文件（核心 19 + AI 4）〔`packages/core/sources.txt`〕。同一份源码编成原生无界面训练环境、浏览器 Wasm（PixiJS + TypeScript 只负责显示与输入）、服务器回放复算。
- **成绩不信客户端**：客户端只上传“种子 + 逐 tick 输入”，服务器用同一份 Wasm 重算排行榜与行为统计；服务器还自己核对配置哈希〔`CONTRACT.md` §0、第 1 次修订第 9 条；`docs/final-sprint/ext-abi.md` §5〕。本机实测（AI 虚拟玩家回放）：一局 36,000 tick 从上传到复算响应平均 245 ms〔`apps/server/README.md`〕。
- **默认路径逐位不变**：新能力以“默认关闭的新字段 + 新函数 + 新导出”加入〔`CONTRACT.md` §1〕。
- **模型格式**：自定义 UDNN1 二进制，Python 导出、C 前向。对导出的 `student_00080.udnn`，随机输入下 numpy 前向与 C 同序参考前向的最大差 7.6e-6〔`docs/final-sprint/training-log.md` TR1 §7〕。

## 4. 三重自迭代

### 4.1 第一环：AI 训练（学生与 Boss 阶段一均已完成）

> 说明：学生阶段一、二的对手是脚本 Boss（含可调强度预设）；Boss 阶段一的对手是脚本学生 + 学生检查点组成的对手池。**不是**严格双方同时训练的自博弈。
>
> 配图（`docs/final-sprint/figures/`，由 `tools/report/training_curves.py` 从真实日志生成，图题标“AI 虚拟玩家对局”）：`train-student-return.png`、`train-student-survival.png`、`train-student-hits.png`、`train-student-kpm.png`、`train-boss-kills.png`、`train-boss-skill-share.png`。源文件 sha256 与快照见 `train-figures-manifest.json`。

- **方法**：共享策略 PPO（Actor / Critic 各 2×128 ReLU）。学生 8 个槽位带存活掩码；Boss 动作为“移动 9 × 出招 5 × 瞄准 16”三头〔`training-log.md` TR1 §3；`CONTRACT.md` §3.7〕。
- **吞吐**：环境本身 24 线程下学生 90,143、Boss 378,916 决策步/秒；PPO 端到端学生阶段一累计 61,264 环境步/秒〔`training-log.md` TR1 §2、TR2 §3〕。
- **学生阶段一**（对原脚本 Boss）：1,975 次更新、258,867,200 环境步，约 1.17 小时后因回报平台化停止〔`training-log.md` TR2 §1、§3〕。内置留出评估（64 局、每局 2 分钟）中，每局被击倒数从 60.81 降到 1.47，回报从 −33.73 升到 10.30〔`evidence/train/student-s1/log.csv`〕。
- **按 Boss 预设的留出评估**（种子 2000001–2000064，训练环境路径）：对原脚本 Boss，学生平均存活从第 80 次更新的 23.4 秒升到第 960 次的 93.2 秒；同期 Boss 每分钟击倒从 4.75 降到 0.56〔`evidence/train/student-s1/eval_checkpoints.json`；`training-log.md` TR2 §4〕。对照：站着不动 5.5 秒，均匀随机 6.2 秒〔`training-log.md` TR1 §5〕。
- **发现并修正“学生打不到 Boss”**：阶段一学生对原脚本 Boss 的命中始终为 0。原因是 Boss 移速 270 px/s 大于学生弹速 260 px/s，而脚本 Boss 还会做 0.6 秒弹道外推〔`training-log.md` E2 §1〕。修正：加入可调强度脚本 Boss 预设（novice / casual / skilled / script）作为混合对手，并加势能型接近塑形〔同上 E2 §2〕。
- **学生阶段二**（从第 1960 次热启动，对手 4 个预设按 0.3 / 0.3 / 0.2 / 0.2 混合）：2,289 次更新、300,023,808 环境步〔`evidence/train/student-s2/summary.json`；`training-log.md` TR2 §5〕。每局命中 Boss：novice 5.05 → 5.95、casual 2.44 → 4.31、skilled 1.03 → 1.88；对原脚本 Boss 仍接近 0（0.08）〔`evidence/train/student-s2/eval_presets.csv`〕。同期 novice 的平均存活从 56.6 秒降到 39.4 秒，主要反映对局变短（Boss 被打死的局从 36/64 增到 62/64），存活按对局结束时刻截尾，不能单独解读〔`evidence/train/student-s1/eval/presets_01960.json`、`evidence/train/student-s2/eval/presets_02289.json`〕。
- **难度档挑选（已完成）**：t1 = `s1_00080`、t2 = `s1_00960`、t3 = `s2_00400`、t4 = `s2_02289`，已挂入网页档位并提交（`286645c`）〔`CONTRACT.md` §6.1；`apps/web/src/content/tiers.json`〕。
- **Boss 阶段一（已完成）**：对手池 = 核心脚本学生 + 阶段一 4 个检查点，终模型 `boss_07630`（sha256 `4e3179c7…45d4e`，200,892 字节，FNV-1a 3073173865）。部署路径 t0–t4 结果见 §2 第 3 条。注意 `danmaku_eval` 中 NN 对 NN 时 64 个种子只有 13–16 种不同结果，有效样本数需随表注明〔`training-log.md` TR2 §10〕。
- **四招分布**：全部检查点的桃李苑与金矿接受次数为 0（§2 第 4 条）。训练端快照与内置评估（对脚本学生）口径为“课表 + 淋浴”两招并用〔`figures/train-boss-skill-share.png`〕。Boss 很快放弃两招的时点见下条。
- **Boss 在 v7 下的续训与探索诊断（结论：inconclusive）**：b2（从 b1 续训 2,289 次更新）内置评估 Boss 死亡率 0.125 → 0.016，击倒 35.9 → 38.8，淋浴 11.55 → 12.30，课表 5.70 → 4.83，桃李苑与金矿始终 0〔`evidence/train/boss-b2/summary.json`〕。v7-fresh 从零训练在第 41 次更新左右放弃桃李苑与金矿（口径：此后每次更新都 < 0.2 次/局；“10 次更新滑动均值 < 0.1”则为第 50 次更新）；v7-explore（熵 0.03 → 0.005）自第 2 次更新起即为 0〔`figures/train-boss-v7-fresh-abandon.png`、`train-boss-v7-skill-counts.png`〕。判 inconclusive 的原因：(a) NN 用课表 + 淋浴、脚本用桃李苑 + 金矿，瞄准与时机混淆，没有“NN 使用这两招”的对照臂；(b) explore 是热启动锁死，fresh 是唯一独立证据且只有一个种子，放弃时策略仍很差；(c) 对 t0，脚本学生下 NN Boss 比脚本 Boss 低 6–9 击倒 / 分（三 NN 均值−script −7.65，区间 [−8.29, −7.02]）；(d) 部署口径有效不同局仅 15–25〔`evidence/train/boss-v7-diag/paired.md`；`training-log.md` DIAG §5〕。能确认的只有：都停在课表 + 淋浴，且在 t2 / t4 的 rand 0.25 口径下击倒效率显著高于脚本 Boss（如 rand 0.25、t2 +7.08 [+6.68, +7.49]）；但同时 Boss 死亡率也更高〔同上 paired.md〕。**不能据此写“课表是最优套路”。**
- **人格 Boss（已实现，NN 版未完成）**：8 个脚本人格预设（莽夫、控场、精算、养生、桃李控、金矿控、乱按、均衡）〔`docs/final-sprint/ai-features.md` §7.2〕，用作第三环的“已知答案”虚拟玩家。按规划的 NN 人格 Boss（不同奖励训练）【待补：是否完成】。

### 4.2 第二环：AI 驱动的自动平衡（v7 已上线；自适应闭环 3 轮后停止，v9 未发布）

- **方法（已实现，有单元测试）**：搜索空间 37 维（四招 25 个键 + 12 个强化幅度）。目标函数五项：四招占比偏离 [15%, 40%] 的惩罚、单位能量击倒的变异系数、难度偏差、L1 正则、人类项（只接受可确认来自真人的数据）〔`docs/final-sprint/balance.md` §3、§5、§6、§10〕。CMA-ES 搜索，前 3 名在留出种子上做种子成对自助法（1000 次）给出 95% 区间后再定稿。候选数超过时做 Bonferroni 校正。
- **演练教训（写入正式流程）**：只看“能量占比”时，搜索把过热的金矿降价（20 → 10），能量占比从 95% 掉到 37%，但按次数金矿仍占 72%，“降价”骗过了指标〔`balance.md` §8.1〕。改为能量占比与次数占比各占一半后，四招次数占比从 3 / 0 / 96 / 0% 变为 31 / 26 / 30 / 14%〔同上 §8.2〕。
- **正式补丁 v7（已验证显著；已上线）**：30 个参数，sha256 `964672d6…`；补丁公开有版本号与中文更新日志，已推送并内嵌；`?baseline=1` 不受影响〔`evidence/balance/v7/evidence_v7.json`、`changelog_v7.md`〕。数字与局限见 §2 第 5 条。
- **自适应迭代（adapt-main，已跑满 3 轮并以振荡停止）**：起点 v7，最多 4 轮；每轮：Boss 在当前补丁下续训 → 评估 → 收敛判定 → 信赖域搜索 → 留出把关（128 种子，成对自助法，显著性 Bonferroni）→ 生成候选补丁。发布闸门默认关闭（`auto_ship=false`），冻结窗口 2026-12-10 16:00 至 2026-12-11 02:00。
  - 第 1 轮：NN 失衡指数 0.7153，混合池 0.1518，未收敛；生成候选补丁 v8（未发布），并以 v8 进入第 2 轮 Boss 续训〔`evidence/balance/adapt-main/iterate.log`〕。
  - 第 2 轮：Boss 续训 1,145 次更新（`boss-adapt-main-r02`，17:46–18:36）后评估：NN 失衡指数 0.8127，混合池 0.1691，仍未收敛；该轮 t4 退化为 0.67 击倒/分、64 局只有 1 种结果。搜索 5,381 秒、421 个候选，留出复评通过，生成 v9。
  - 第 3 轮：Boss 在 v9 下续训 1,145 次更新（20:11–20:57）后评估：NN 失衡指数 **0.6227**，混合池 0.1096，仍未收敛；t4 恢复为 **3.77 击倒/分、Boss 死亡率 0.328、14 种**不同结果——第 2 轮的僵局没有延续。矩阵诊断（3 Boss × 3 补丁 × 3 档 × 3 口径、81 格）表明它不是任一单因素：v7 下 r02 正常、v8 下 b2 不锁，只有 r02 × v8 精确参数才锁，属三方交互型首波死锁（诊断与修复见 §2 第 7 条、`balance-adaptive.md` §15）。
  - 循环以 `oscillating` 停止（v7→v8→v9 有 ≥60% 被调整的参数方向相反），不是收敛。最终补丁 v9，未发布。
  - **仍不能写成“自适应有效”**：三轮失衡指数 0.7153 → 0.8127 → 0.6227，没有单调下降；且第 2 轮在 t4 有效样本只有 1 时仍被接受。该缺口已补：接受闸门现在检查每档有效样本、t4 击倒下限与 Boss 死亡率上限，第 2 轮的真实回放会被拒绝（见 §2 第 7 条）。
- **已知局限**：NN Boss 在 v7 下仍只用课表 + 淋浴；t2 / t4 的有效不同局少（36 与 16 / 128）；补丁只在 AI 虚拟玩家上评估，真人数据未到。

### 4.3 第三环：隐式反馈识别玩家倾向（管线已实现，只在 AI 虚拟玩家上演练）

- **只用隐式信号**：每局 13 维特征全部来自服务器复算与输入序列（四招能量占比、拒绝率、与学生的平均距离、移动占比、满能量空转、每分钟击倒、强化取向等），不用问卷〔`docs/final-sprint/insight.md` §2.2；`apps/server/src/features.mjs`；`HANDOFF.md` §9〕。演练中 2 维因缺失率高或方差为 0 被剔除，实际用 11 维聚类〔`insight.md` §4.2〕。
- **算法**：特征标准化后做 k-means（k = 3..5，按轮廓系数选），按质心规则命名“教授画像”；对玩家 × 配方矩阵做带置信度的隐式 ALS 得到先验；服务器用 Beta-Bernoulli 汤普森采样推荐学生档位，界面写明推荐原因，玩家可手动改〔`insight.md` §2；`CONTRACT.md` §6.1〕。
- **AI 虚拟玩家演练（全部不是真人数据）**：32 个 isBot 机器人（8 人格 × 4）各打 12 局，共 384 局，服务器复算 384/384 通过〔`insight.md` §4.1〕。聚类选出 k = 5（轮廓系数 0.323，簇之间分得并不开）；与已知人格的匈牙利匹配准确率 0.599（k = 5 时上限 0.625）。控场、精算、养生、桃李控、金矿控 5 个人格各有九成以上的局落在同一簇，但莽夫与桃李控、乱按与金矿控分别共簇〔`insight.md` §4.2 混淆矩阵〕。3000 轮 × 20 种子的模拟中，汤普森采样（ALS 先验）累计遗憾 354.3，随机 1135.3，平坦先验 396.1〔`insight.md` §4.4〕。
- **线上档位版**：匈牙利准确率 0.518，RMSE 0.320，最佳臂 3/8〔`insight.md` §8.1，**live-lab 待归档**〕。
- **必须同时说的局限**：机器人“是否继续玩”按我们写的偏好模型抽样，模拟用户与 ALS 先验同源。所以“ALS 先验降低遗憾”只是模拟内部的结论，不能外推到真人〔`insight.md` §4.5〕。
- **真人数据**：见附录 F，目前 0 局。

## 5. 联网与对决（已上线）

- **排行榜与每日一考**：上传回放 → 服务器复算 → 入榜；篡改回放、错误哈希被拒；每日一考全服同一种子、同一版规则〔`apps/server/README.md`；`CONTRACT.md` §7〕。
- **部署**：荷兰 VPS（Node 24，`/opt/danmaku`，systemd 资源上限 MemoryMax 512M、CPUQuota 60%、Nice 10、沙箱）。预检 7/7 通过（2026-12-10 复跑）；外网复测 `index.html` 未压缩 2,503,891 字节、br 1,312,753 字节、gzip 1,381,078 字节，304 约 0.65–0.7 秒〔`deploy-log.md` 的“试玩预检与压测”“试玩网络加固部署与外网复测”两节〕。回滚演练通过。`pmrec` 服务与 `/opt/pmrec` 未改动〔`deploy-log.md`〕。
- **服务器资源**：danmaku 进程内存峰值 70.3 MiB，CPU 窗口最高 41% 配额（灌数期间）；试玩瓶颈是单 IP 限流而非 CPU；2026-12-09 09:56 UTC 的发布已放宽（每 IP 注册突发 40 后每 6 秒 1 个、上传突发 60 后每秒 1 局、对决连接 40 条），并改为环境变量可调〔`deploy-log.md`“试玩网络加固部署与外网复测”；`apps/server/src/config.mjs`〕。
- **内卷对决**：两人同种子各打各的场，实时看到对方进度，自己清一波就给对面加学生。对手可以是真人，也可以是本地第二个核心实例跑的 AI Boss，界面标“AI 虚拟玩家 · 不是真人”〔`CONTRACT.md` §6、§7〕。**AI 对手默认用 NN Boss**：`boss-b1_07630`（200,892 字节）内嵌于 `apps/web/src/content/models/embedded.json`，由 `apps/web/src/duel/aiOpponent.ts` 的 NN 分支装入 `MODEL_SLOT_BOSS`（`kind=1`），装不上或运行时被拒才回退脚本 Boss；AI 图鉴入口在 `apps/web/src/gallery/aiMatch.ts`。`tests/web/boss-model.mjs` 断言 `kind=1` 且哈希一致（该检查手动运行，未并入 `npm test`）〔`apps/web/src/duel/aiOpponent.ts`；`docs/final-sprint/training-log.md`〕。
- **实时非对称**（一人当 Boss、一人控学生）：【待补：是否启动。按计划只有主线全部验收后才做〔`HANDOFF.md` §6 第 3 波 X〕】。

## 6. 工程质量

- **黄金轨迹守门**：改动前录下 10 份原生快照轨迹（共 36,010 份快照）和 12 份 `sim` 输出；任何核心改动后新生成的轨迹必须与之逐字节相同〔`CONTRACT.md` §1；`HANDOFF.md` §3.3〕。本地守门脚本 `scripts/check-golden.sh`（快照共约 100 MB，放在被忽略的 `.sprint-logs/golden*`，未入库）结果 PASS = 46、FAIL = 0（2026-12-09 23:44 由母代理复跑确认，CTest 23/23）；可复核的机制是 `tests/web/compare-core.mjs` 与 `apps/sim` 的 12 组场景。
- **数字核对**：`check_report_numbers.py` 119 条断言对 evidence / runs 文件逐条核对，不一致 0 条（2026-12-09 母代理重跑）。
- **原生 / Wasm 对照、浏览器回归、服务器与平衡与训练测试（2026-12-09 23:44–23:55 本轮全部实测复核）**：`npm run build` 重跑 22 秒，单文件仍为 sha256 `b84bb56…`、2,503,891 字节（可复现，嵌入 Wasm 101,056 字节）；test:core 对照 36,010 tick、maxFloatDelta 0（容差 0.002）；原生 CTest 23/23；test:input 54 例 / 431 断言；test:browser 282 项；test:endless 单局 18 项检查（920 tick、3 次手动出招、0 拒绝）；test:mobile 18 + 326 项（另 mobile-input 35 例 / 585 断言，8 套设备配置、0 外链请求）；server 86 项；balance 165 项；train 133 项；test:monorepo 73 项全过（打包 752 文件、12 个许可证、zip 15,279,096 字节）。全部 exit 0。
- **已知红灯如实记录**：test:monorepo 曾在交付物未同步时失败于“packaged standalone preserves the verified game bytes”；本次把 `demo/ustc-danmaku.html` 同步为构建产物（同为 `b84bb56…`、2,503,891 字节）后 73/73 通过。另：本机 shell 若设置 `NoDefaultCurrentDirectoryInExePath=1`，`cmd.exe` 的启动器检查会假失败，去掉该变量即通过，属环境而非仓库缺陷。
- **测试口径修正**：早期部分浏览器测试（w1-modes、w2-online、w3-ai-duel、w4-onboarding、fullscreen-smoke）假设的是未训练档位与 v5 行为，已在第 4 波改为基于事实的断言。
- **验证代理纠错**：每个实现任务后接一个独立“验证并修复”代理。纠错记录共 53 条由验证代理发现并处理，另 2 条是母代理自身的纠错〔`docs/final-sprint/ai-usage-log.md`；分类统计见 `docs/final-sprint/report/ai-usage-summary.md`〕。典型例子：回放可被重新编码绕过去重，从而“偷”走别人的每日成绩〔S2 条目〕；AI 特征里学生出生那一帧的速度被算成最大值〔A2 条目〕；第二环曾把机器人数据当成真人数据〔B 条目〕。

## 7. AI 使用与纠错

- 摘要见 `docs/final-sprint/report/ai-usage-summary.md`，原始记录见 `docs/final-sprint/ai-usage-log.md`。
- **分工**：1 个母代理只做规划、拆任务和验收，不写实现；实现与验证由子代理完成，最多“母 → 子”两层〔`HANDOFF.md` §0；`ai-usage-log.md` 第一节〕。第 1 波记录 16 个子代理（实现 8、验证 8）。第 2 波以后的子代理数量与模型：工作流记录与 journal 可核对，但**记录所写模型未逐任务核验**，报告中只写“记录所写”。
- **纠错要点**：按记录归类，界面与文案问题最多（12 条），其次是安全与数据诚信（9 条）。从发现方式看，多数（35 条）来自对照契约读代码，而不是测试失败〔`ai-usage-summary.md` §3–§4；归类为人工判定〕。另一类反复出现的问题：实现代理的自报不可靠，例如自报“无需修改”、未验证即归因于环境、放宽断言掩盖失败〔同上 §5〕。
- **平台局限**：子代理不能直接写报告类 `.md` 文件（工具拒绝，规则“子代理应以文本返回”）；报告文档由母代理落盘。
- **我们人工做的部分**：【待补：三位同学审阅、改写、试玩与把关的具体内容】

## 8. 附录

- **附录 A 玩法与架构**：§2、§3 的完整版；档位模型哈希见 `CONTRACT.md` §6.1 与 `tiers.json`（t1 `s1_00080`、t2 `s1_00960`、t3 `s2_00400`、t4 `s2_02289`，提交 `286645c`）。
- **附录 B 第一环**：B.1 学生两阶段（§4.1）；B.2 Boss 终评（§2 第 3 条与 `boss-final/tables.md`）；B.3 b2 / fresh / explore（§4.1 末条）；B.4 人格 Boss【待补】。
- **附录 C 第二环**：C.1 方法（§4.2）；C.2 v7 全文（30 参数、sha256 `964672d6…`、局限四条）；C.3 自适应迭代（§4.2；3 轮后因振荡停止，v9 未发布）；C.4 演练口径教训。
- **附录 D 工程质量**：§6 全文。
- **附录 E AI 使用与纠错**：§7 全文。
- **附录 F 第三环与真人数据**：F.1 方法与 AI 虚拟玩家结果（§4.3）；F.2 **真人对局 0 局**。图位 `human-*.png` 为占位，标明“AI 虚拟玩家 / n = 0”，**样本不足（< 30 局）不建模**〔`insight.md` §2.3 第 5 条〕。
- **附录 G 图表清单与重跑命令**：`docs/final-sprint/figures/` 共 23 张 PNG，`train-figures-manifest.json` 已登记全部 23 张的 sha256 与源文件。23 张中 19 张由四个脚本生成（`training_curves.py`、`balance_figures.py`、`insight_figures.py`、`human_placeholder.py`）；`balance-v7-shares.png`、`balance-v7-search.png` 由 `tools/balance/plot.py` 生成后改名（已复现，与提交文件逐字节一致）；`three-loops.png` 由 `three_loops.py` 生成；`balance-v7-objective.png` 是 bal7 证据的一次性历史图，绘图脚本未入库，数值可由 `evidence_v7.json` 的 `objective_before/after` 复核。这四张由 `register_figures.py` 补登。核对与归档：`.venv/Scripts/python.exe tools/report/check_report_numbers.py`（119 条）、`archive_evidence.py`。

## 9. 真人数据（单独一节）

截至 2026-12-09：**真人对局 0 局**。试玩安排见 `docs/final-sprint/playtest-1210.md`（2026-12-10 晚；已定走 VPS 线上 `http://82.47.146.198/`，本机服务器只作故障备用，已实测 6/6）。

【待补：试玩组织时间、人数、局数；真人选招占比；真人画像分布；真人与 AI 虚拟玩家对比。真人局数少于 30 时不建真人模型，如实写“样本不足，不建模”。】

---

## 各人贡献（1 页，留给三位同学填写）

| 成员 | 负责内容 | 主要产出（文件 / 提交） | 备注 |
|---|---|---|---|
| 【待填：成员 1】 | | | |
| 【待填：成员 2】 | | | |
| 【待填：成员 3】 | | | |

---

## 定稿前待办（定稿时删除本节）

1. 拿到教师对报告和视频的要求后，调整篇幅与结构。
2. adapt-main 三轮与僵局证据已入库；`balance_figures.py` 已按三轮重跑并同步图与清单（2026-12-10），§2 第 6–7 条与 §4.2 的数字经 `check_report_numbers.py` 119 条核对（0 不一致）。
3. `archive_evidence.py` 已于 2026-12-10 重跑：483 个文件、7316 KB，清单与磁盘双向一致（10 个历史手工归档文件不在此清单，见 `evidence/README.md`）。
4. `check-golden.sh`（46 / 0）与全部测试已于 2026-12-09 23:44–23:55 复跑并写入 §6；交付物已同步（`e558d06`），只剩 Pages 发布待用户批准。
5. 第 3 天真人导出后，`human_placeholder.py --export` 重跑并改写附录 F.2。
6. 已核对（2026-12-10）：NN 分支可达、内嵌 `boss-b1_07630`、`kind=1`；报告 §5 已按代码改写。
7. 三位同学的贡献表与“人工做的部分”。
