# 《科大弹幕录：绩点保卫战》最终报告初稿

> **格式待用户确认。** 教师对报告页数、视频时长和代码提交方式的要求还没有转述过来。本稿暂按早期规划包的口径起草：正文讲亮点，不超过 2 页；各人贡献另占 1 页；宣传视频 30–180 秒（分镜见 `video-storyboard.md`）。拿到教师要求后再压缩或调整结构。
>
> **写作约定（定稿时删除本框）**
> - 每个数字后面的〔 〕写着证据文件路径。定稿前逐条核对，不要删掉证据就改数字。
> - `tools/train/runs/`、`tools/balance/runs/`、`tools/insight/runs/` 在 `.gitignore` 里，**不入库**；报告引用的小型证据已由 `tools/report/archive_evidence.py` 归档到 `docs/final-sprint/evidence/`（清单 `MANIFEST.json`，说明见该目录 `README.md`；模型检查点与大文件未归档，`log.csv` 为抽样，但保留全部评估行）。Boss 阶段一训练结束后需重跑该脚本。
> - **【待补：…】** 表示结果还没跑出来，不得预填数字。
> - 本稿所有对局数字都来自 **AI 虚拟玩家**之间的对局（学生策略、Boss 策略、脚本 Boss、脚本学生、isBot 机器人）；**截至 2026-12-09 没有任何真人数据**。真人数据单独成节（§8），目前全是占位。
> - 状态用词沿用 `AGENTS.md`：规划 / 已实现 / 已验证。

---

## 1. 一句话

玩家扮演 Boss 教授，用四招“绩点弹幕”围剿会躲、会反击的学生。学生 AI 已用强化学习训练完两个阶段，Boss AI 正在训练；我们还实现了两套工具：一套根据 AI 对局数据给游戏生成平衡补丁（目前只做过演练），一套根据玩家的操作习惯识别“教授画像”、推荐对手难度（目前只在 AI 虚拟玩家上演练）。我们把这三件事合称“三重自迭代”。

## 2. 玩法

- **角色反转**：玩家控制 Boss，WASD 走位、鼠标瞄准；按住 1–4 预瞄、松手发射、Space 取消〔`AGENTS.md`“权威来源”2026-10-07 记录〕。手机上自动切换为左侧摇杆 + 右侧选招转盘〔`docs/mobile-controls.md`〕。
- **四招**：桃李苑·绿色圆圈好辣、选课系统·课表华容道、一教金矿·绩点淘金、期末总评·绩点淋浴（局内简称桃李苑、课表、金矿、淋浴），费用 25 / 50 / 20 / 100，共享能量与冷却〔`AGENTS.md`；`docs/web-balance-findings-v5.md`〕。
- **无尽模式**：清波后预告 120 tick，再依次派 3→4→5→6→7→8 人，之后持续每波 8 人；只有 Boss 死亡才结束。GPA 只由累计击倒数 n 决定：`floor(430·n/(n+20))/100`〔`AGENTS.md`；`docs/demo-rules.md`〕。
- **肉鸽强化**（冲刺新增，已实现）：波间三选一，共 12 个强化〔`docs/final-sprint/CONTRACT.md` §3.1、§3.4，`DEMO_PERK_COUNT 12u`、`DEMO_PERK_OFFER_SIZE 3u`；`docs/final-sprint/params.md` §5〕。
- **模式**（已实现）：经典（`?baseline=1`，原规则）、标准、每日一考、内卷对决、AI 图鉴、30 秒新手引导〔`docs/final-sprint/CONTRACT.md` §6〕。
- **学生 AI 档位**：第0届·旁听生（脚本学生）、大一新生、普通班、学霸班、卷王班〔`docs/final-sprint/CONTRACT.md` §6.1〕。已提交版本（提交 `1305d70`）的档位表里 t1–t4 模型哈希为空，即网页仍用脚本学生〔`apps/web/src/content/tiers.json`〕。【待补：训练出的学生模型挂到 t1–t4 并内嵌进单文件——2026-12-09 工作区已有另一任务未提交的挂载（s1_00080 / s1_00960 / s2_00400 / s2_02289），待验收后改写本条】

## 3. 技术架构

> 配图：`docs/final-sprint/figures/three-loops.png`（三重自迭代示意，底部一栏即共享核心）。

1. **一份纯 C 核心，三处运行**：`packages/core` 是唯一的规则实现，`sources.txt` 现为 23 个源文件〔`packages/core/sources.txt`；`docs/final-sprint/CONTRACT.md` 第 1 次修订第 1 条〕。同一份源码编成三份：原生无界面训练环境（MinGW + OpenMP 批量环境）〔`tools/train/env/README.md`〕、浏览器里的 Wasm（PixiJS + TypeScript 只负责显示与输入）〔`docs/web-demo-plan.md`〕、服务器上的回放复算〔`apps/server/README.md` 文首状态说明〕。
2. **成绩不信客户端**：客户端只上传“种子 + 逐 tick 输入”，服务器用同一份 Wasm 重算，排行榜和全部行为统计都取复算结果。服务器还必须自己核对配置哈希，不信任客户端写在回放头里的参数〔`docs/final-sprint/CONTRACT.md` §0、第 1 次修订第 9 条；`docs/final-sprint/ext-abi.md` §5〕。本机实测（AI 虚拟玩家回放）：一局 36,000 tick（10 分钟）从上传到复算响应平均 245 ms〔`apps/server/README.md` 第 80–81 行〕。【待补：VPS 上的复算耗时与内存占用——服务器尚未在 VPS 部署〔`apps/server/README.md` 第 5 行〕】
3. **默认路径逐位不变**：所有新能力都以“默认关闭的新字段 + 新函数 + 新导出”的形式加入，守门手段见 §6〔`docs/final-sprint/CONTRACT.md` §1〕。
4. **策略以配置为条件**：AI 观测里带 16 维配置条件块，训练时随机化参数（`randomize=0.5`），目的是让平衡补丁改数值后不必从零重训〔`docs/final-sprint/ai-features.md` §4；`docs/final-sprint/training-log.md` TR1 §3〕。（补丁后策略是否仍然好用，尚未验证。）
5. **模型格式**：自定义 UDNN1 二进制格式，Python 导出、C 前向。对正式运行导出的 `student_00080.udnn`，随机输入下 numpy BLAS 前向与“按 C 同序逐项求和”的参考前向最大差 7.6e-6；C 侧 `ai_model_load` 能装入并跑完 64 局，改坏版本号会被拒绝〔`docs/final-sprint/training-log.md` TR1 §7〕。

## 4. 三重自迭代

### 4.1 第一环：AI 训练（学生两阶段已完成，Boss 进行中）

> 说明：学生阶段一、二的对手是脚本 Boss（含可调强度预设），Boss 阶段一的对手是脚本学生 + 学生检查点组成的对手池；目前还不是双方同时训练的严格自博弈。
>
> 配图：`train-student-return.png`、`train-student-survival.png`、`train-student-hits.png`、`train-student-kpm.png`、`train-boss-kills.png`、`train-boss-skill-share.png`（均在 `docs/final-sprint/figures/`）。这些图由 `tools/report/training_curves.py` 从真实日志生成，图题标“AI 虚拟玩家对局”；生成时的源文件 sha256 与快照见 `docs/final-sprint/report/train-figures-manifest.json`。

- **方法**：共享策略 PPO（Actor/Critic 各 2×128 ReLU），学生 8 个槽位带存活掩码；Boss 动作为“移动 9 × 出招 5 × 瞄准 16”三头〔`docs/final-sprint/training-log.md` TR1 §3；`docs/final-sprint/CONTRACT.md` §3.7〕。
- **吞吐**：环境本身在 24 线程下为学生 90,143、Boss 378,916 决策步/秒；PPO 端到端（RTX 5070 Laptop + 24 线程）学生阶段一累计 61,264 环境步/秒〔`docs/final-sprint/training-log.md` TR1 §2、TR2 §3〕。
- **学生阶段一**（对原脚本 Boss）：1,975 次更新、258,867,200 环境步，约 1.17 小时后因回报平台化停止〔`docs/final-sprint/training-log.md` TR2 §1、§3〕。内置留出评估（64 局、每局 2 分钟）中，学生每局被击倒数从训练前的 60.81 降到第 1960 次更新的 1.47，回报从 −33.73 升到 10.30〔`docs/final-sprint/evidence/train/student-s1/log.csv` 的 `eval_kills`、`eval_return` 列，第 0 与第 1960 次更新〕。
- **按 Boss 强度预设的留出评估**（世界种子 2000001–2000064，默认配置，强化开，训练环境路径）：对原脚本 Boss，学生平均存活从第 80 次更新的 23.4 秒升到第 960 次的 93.2 秒；同期 Boss 每分钟击倒从 4.75 降到 0.56〔`docs/final-sprint/evidence/train/student-s1/eval_checkpoints.json`；`docs/final-sprint/training-log.md` TR2 §4 表〕。对照：站着不动 5.5 秒，均匀随机 6.2 秒〔`docs/final-sprint/training-log.md` TR1 §5〕。
- **发现并修正“学生打不到 Boss”**：阶段一学生对原脚本 Boss 的命中始终为 0。原因是 Boss 移速 270 px/s 大于学生弹速 260 px/s，而脚本 Boss 还会做 0.6 秒的弹道外推〔`docs/final-sprint/training-log.md` E2 §1〕。修正办法：加入可调强度的脚本 Boss 预设（novice / casual / skilled / script）作为混合对手，并加势能型接近塑形〔同上 E2 §2〕。
- **学生阶段二**（从阶段一第 1960 次更新热启动，对手为 4 个预设按 0.3/0.3/0.2/0.2 混合）：2,289 次更新、300,023,808 环境步〔`docs/final-sprint/evidence/train/student-s2/log.csv` 末行；`docs/final-sprint/evidence/train/student-s2/summary.json`；配置见 `docs/final-sprint/training-log.md` TR2 §5〕。从阶段一第 1960 次到阶段二第 2289 次，每局命中 Boss：novice 5.05 → 5.95、casual 2.44 → 4.31、skilled 1.03 → 1.88；对原脚本 Boss 仍接近 0（0.08）〔`docs/final-sprint/evidence/train/student-s1/eval_checkpoints.json`；`docs/final-sprint/evidence/train/student-s2/eval_presets.csv` 第 2289 行〕。同期对 novice 的学生平均存活从 56.6 秒降到 39.4 秒，但这主要反映对局变短：novice Boss 被打死的局从 36/64 增到 62/64，平均局长从约 92 秒降到约 48 秒，而存活按对局结束时刻截尾；Boss 每分钟击倒反而从 1.05 降到 0.82〔`docs/final-sprint/evidence/train/student-s1/eval/presets_01960.json`、`docs/final-sprint/evidence/train/student-s2/eval/presets_02289.json` 的 `env_path` 段〕。注意：阶段二的最终结果还没有写进 `training-log.md`。【待补：训练日志补记阶段二终点与部署路径（`danmaku_eval`）复评】
- **难度档挑选**：【待补：从阶段一/二检查点中按留出评估挑 3–4 个，作为大一新生…卷王班，并记录 sha256（工作区已有未提交、未验收的挑选结果）】
- **Boss 阶段一**（对手池 = 核心脚本学生 + 阶段一 4 个检查点，各占约 0.2）：计划 10 亿环境步，仍在训练〔`docs/final-sprint/training-log.md` TR2 §6〕。短试跑第 100 次更新的 Boss 模型：对核心脚本学生每分钟击倒 16.51（原脚本 Boss 为 21.20），对阶段一 NN 学生 4.77（原脚本 Boss 为 0.41）〔`docs/final-sprint/training-log.md` TR2 §6 部署路径对照〕。【待补：Boss 阶段一最终评估，包括对各届学生分档的击倒、存活和四招占比。注意 `danmaku_eval` 中 NN 对 NN 时 64 个种子只有 13–16 种不同结果，需注明有效样本数〔同上 TR2 §10〕】
- **AI 发现“课表”套路**：Boss 策略在训练中很快放弃了桃李苑和金矿（训练端第 60 次更新起两招为 0）。第 300 次更新的模型做部署评估时，课表占出招次数的 97.7%（对 4 个 NN 学生档为 98.9%–99.9%），桃李苑和金矿都是 0；而同一次评估里，淋浴的单位能量击倒（0.0291）约为课表（0.0162）的 1.8 倍〔`docs/final-sprint/training-log.md` TR2 §10“Boss 四招使用分布”〕。也就是说，“课表用得最多”不等于“课表单位能量最划算”，原因尚未查清。另外，训练端与内置评估（对脚本学生）口径下是“课表 + 淋浴”两招并用，见 `train-boss-skill-share.png`。我们**没有**用奖励项或强制轮换去掩盖这个现象，而是把它当作平衡诊断线索交给第二环〔同上；`AGENTS.md`“离线 AI 的高频选招是平衡诊断线索”〕。【待补：Boss 训练结束后的最终四招占比；目前的曲线是训练中快照】
- **人格 Boss**（已实现）：8 个脚本人格预设（莽夫、控场、精算、养生、桃李控、金矿控、乱按、均衡），行为统计见〔`docs/final-sprint/ai-features.md` §7.2〕，用作第三环的“已知答案”虚拟玩家。按规划还要用不同奖励训练 NN 人格 Boss〔`docs/final-sprint/HANDOFF.md` §7 第 5 条〕。【待补：是否完成】

### 4.2 第二环：AI 驱动的自动平衡（工具已实现，只做过演练）

- **方法**（已实现，有 28 项单元测试）：搜索空间 37 维（四招 25 个键 + 12 个强化幅度）。目标函数由五项组成：四招占比偏离 [15%, 40%] 的惩罚、各招单位能量击倒的变异系数、难度偏差、L1 正则、人类项。用 CMA-ES 搜索，前 3 名在留出种子上按种子成对自助法（演练 1000 次）给出 95% 区间后再定稿〔`docs/final-sprint/balance.md` §3、§5、§6、§10〕。人类项只接受可确认来自真人的数据〔同上 §5；`docs/final-sprint/ai-usage-log.md` 任务 B 纠错条目〕。
- **演练结果（不是正式补丁）**：Boss 为脚本 skilled 预设，学生档为核心脚本学生 + 阶段一 2 个早期模型（`student_00080`、`student_00320`），难度目标为演练占位值。演练 A 选定的候选在 48 个留出种子上把目标函数从 0.862 降到 0.221（差值 −0.641，95% 区间 [−0.732, −0.608]）〔`docs/final-sprint/balance.md` §8、§8.1〕。
- **演练里的真实发现**：只看“能量占比”时，搜索把过热的金矿降价（20→10），s1_00320 档能量占比从 95% 掉到 37%，但按次数算金矿仍占 72%。“降价”骗过了指标，Boss 并没有换着用〔`docs/final-sprint/balance.md` §8.1〕。改为能量占比与次数占比各占一半（演练 B）后，s1_00320 档的四招次数占比从 3%/0%/96%/0% 变为 31%/26%/30%/14%〔同上 §8.2〕。这个口径教训会带进正式运行（规划）。
- **正式补丁**：【待补：v7（教学改革第 1 版），对手池用 NN Boss/人格 Boss + 训练出的学生档；参数前后对照、留出复评区间、中文更新日志〔产物路径规划见 `docs/final-sprint/balance.md` §7、§9〕】【待补：v8 与“不平衡指标随版本下降”图】

### 4.3 第三环：隐式反馈识别玩家倾向（管线已实现，只在 AI 虚拟玩家上演练）

- **只用隐式信号**：每局 13 维特征全部来自服务器复算和输入序列（四招能量占比、拒绝率、与学生的平均距离、移动占比、满能量空转、每分钟击倒、强化取向等），不用问卷〔`docs/final-sprint/insight.md` §2.2；`apps/server/src/features.mjs` 的 `PERSONA_FEATURES`；`docs/final-sprint/HANDOFF.md` §9〕。演练中有 2 维因缺失率高或方差为 0 被剔除，实际用 11 维聚类〔`docs/final-sprint/insight.md` §4.2〕。
- **算法**：特征标准化后做 k-means（k=3..5，按轮廓系数选），再按质心规则命名“教授画像”；对玩家 × 配方矩阵做带置信度的隐式 ALS，得到先验；服务器用 Beta-Bernoulli 汤普森采样推荐学生档位，界面写明推荐原因，玩家可手动改〔`docs/final-sprint/insight.md` §2；`docs/final-sprint/CONTRACT.md` §6.1〕。
- **AI 虚拟玩家演练（全部不是真人数据）**：32 个 isBot 机器人（8 人格 × 4）各打 12 局，共 384 局，服务器复算 384/384 通过〔`docs/final-sprint/insight.md` §4.1〕。聚类选出 k=5（轮廓系数 0.323，簇之间分得并不开），与已知人格的匈牙利匹配准确率为 0.599（k=5 时上限 0.625）；控场、精算、养生、桃李控、金矿控 5 个人格各有九成以上的局落在同一个簇，但莽夫与桃李控、乱按与金矿控分别共簇〔同上 §4.2 混淆矩阵〕。3000 轮 × 20 种子的模拟中，汤普森采样（ALS 先验）的累计遗憾为 354.3，随机推荐 1135.3，平坦先验 396.1〔同上 §4.4，回报 = 是否继续〕。
- **必须同时说的局限**：机器人“是否继续玩”是按我们写的偏好模型抽样的，模拟用户和 ALS 先验也来自同一模型。所以“ALS 先验降低遗憾”只是模拟内部的结论，不能外推到真人〔`docs/final-sprint/insight.md` §4.5〕。
- **真人数据**：见 §8，目前 0 局。

## 5. 联网与对决（已实现，本机测试通过；尚未上线）

- **排行榜与每日一考**：上传回放 → 服务器复算 → 入榜；篡改的回放、错误的哈希会被拒；每日一考全服同一种子、同一版规则〔`apps/server/README.md`；`docs/final-sprint/CONTRACT.md` §7〕。服务器测试 77/77 通过（2026-12-09 本机）〔提交 `1305d70` 说明；`apps/server/README.md` 第 6 行〕。
- **内卷对决**：两人同种子各打各的场，实时看到对方进度，自己清一波就给对面加学生。对手可以是真人，也可以是本地第二个核心实例跑的 AI Boss，界面会标“AI 虚拟玩家 · 不是真人”〔`docs/final-sprint/CONTRACT.md` §6、§7；`docs/final-sprint/ai-usage-log.md` W3 条目〕。目前 AI 对手是脚本 Boss，尚未装入训练出的 Boss 模型〔`apps/web/src/duel/aiOpponent.ts` 的 `label`〕。浏览器测试 w3-ai-duel 27/27、w3-online-duel 18/18（无头 Chrome，脚本控制，不是真人试玩）〔提交 `1305d70` 说明〕。
- **部署**：部署说明和带资源上限的 systemd 模板已写好〔`apps/server/deploy/DEPLOY.md`、`apps/server/deploy/danmaku.service`〕。【待补：VPS 部署、外网冒烟（健康检查、上传一局、查榜、对决握手）与实测内存/CPU】【待补：真人对决场次】
- **实时非对称**（一人当 Boss、一人控学生）：【待补：是否启动。按计划只有主线全部验收后才做〔`docs/final-sprint/HANDOFF.md` §6 第 3 波 X〕】

## 6. 工程质量

- **黄金轨迹守门**：改动前录下 10 份原生快照轨迹（共 36,010 份快照）和 12 份 `sim` 输出；任何核心改动后新生成的轨迹必须与之逐字节相同〔`docs/final-sprint/CONTRACT.md` §1；`docs/final-sprint/HANDOFF.md` §3.3〕。最近一次提交前 `check-golden.sh` 结果为 PASS=46 FAIL=0〔提交 `1305d70` 说明〕。
- **原生 / Wasm 对照**：`test:core` 对照 36,010 tick，`maxFloatDelta 0`；原生 CTest 23/23 通过〔提交 `1305d70` 说明〕。
- **浏览器回归**：test:browser 282 项、test:input 54 例 431 断言、test:mobile 18 + 326 项均通过〔提交 `1305d70` 说明〕。这些都是脚本控制器在无头 Chrome 里跑的，不是真人试玩。
- **已知红灯如实记录**：交付物同步前，test:monorepo 中“packaged standalone preserves the verified game bytes”预期失败〔提交 `1305d70` 说明〕。
- **验证代理纠错**：每个实现任务后接一个独立的“验证并修复”代理。纠错记录里共有 53 条由验证代理发现并处理的问题，另有 2 条是母代理自身的纠错〔`docs/final-sprint/ai-usage-log.md` 第二、三节；分类统计见 `docs/final-sprint/report/ai-usage-summary.md`〕。典型例子：把回放重新编码就能绕过去重，“偷”走别人的每日成绩〔`ai-usage-log.md` S2 条目〕；AI 特征里学生出生那一帧的速度被算成最大值〔A2 条目〕；第二环会把机器人数据当成真人数据〔B 条目〕。

## 7. AI 使用与纠错

- 摘要见 `docs/final-sprint/report/ai-usage-summary.md`，原始记录见 `docs/final-sprint/ai-usage-log.md`。
- 分工：1 个母代理只做规划、拆任务和验收，不写实现；实现与验证由子代理完成，最多“母 → 子”两层〔`docs/final-sprint/HANDOFF.md` §0；`docs/final-sprint/ai-usage-log.md` 第一节〕。第 1 波记录了 16 个子代理（实现 8、验证 8）〔`ai-usage-log.md` 第一节〕。【待补：第 2 波以后的子代理数量与实际使用的模型——记录里没有登记；记录所写模型未逐任务核验】
- 纠错要点：按记录归类，界面与文案问题最多（12 条），其次是安全与数据诚信（9 条）。从发现方式看，多数（35 条）来自对照契约读代码，而不是测试失败〔`docs/final-sprint/report/ai-usage-summary.md` §3–§4；归类为人工判定，逐条映射见其 §6〕。另有一类反复出现的问题：实现代理的自报不可靠，例如自报“无需修改”、未验证就归因于环境、放宽断言掩盖失败〔同上 §5〕。
- 我们人工做的部分：【待补：三位同学审阅、改写、试玩与把关的具体内容】

## 8. 真人数据（单独一节）

截至 2026-12-09：真人对局 0 局。

【待补：试玩组织时间、人数、局数；真人选招占比；真人画像分布；真人与 AI 虚拟玩家对比。真人局数少于 30 时不建真人模型〔`docs/final-sprint/insight.md` §2.3 第 5 条〕，如实写“样本不足，不建模”。】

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
2. 【已做，Boss 阶段一结束后需重跑】证据归档已完成：运行 `.venv/Scripts/python.exe tools/report/archive_evidence.py`，把小型证据复制到 `docs/final-sprint/evidence/`（含 `MANIFEST.json` 与 `README.md`）。当前 `boss-b1` 仍在训练，归档的是训练中快照；训练结束后重跑并复核引用数字。
3. 补完所有【待补】。Boss 训练结束后重跑 `.venv/Scripts/python.exe tools/report/training_curves.py`，用新的 `train-figures-manifest.json` 核对快照。
4. 第二环正式补丁出来后，用 `tools/balance/plot.py` 画“不平衡指标随版本下降”图，放进 `docs/final-sprint/figures/`。
5. 有真人数据后单独出图，图题注明样本量。
