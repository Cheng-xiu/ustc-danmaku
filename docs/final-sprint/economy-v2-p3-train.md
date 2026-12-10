# 经济 v2 P3：NN Boss 在递增费经济下重训——方案与管线冒烟

状态（2026-12-10，工作树 `D:/ustc-danmaku-econ`，分支 `feat/econ-v2`，**未提交**）：**管线已打通并冒烟（≤3 分钟、≤6 线程），全量训练未做。** 本文的方案部分是规划，不是结论；冒烟数字只证明“能跑、能记录、能导出、能装载”，不说明任何策略好坏。全部数据是 AI 虚拟玩家对局（脚本/NN Boss × 脚本/NN 学生），**不是真人数据**。

依据：`economy-v2-plan.md`（§5 P3、§7 明确不做）、`economy-v2-spec.md`（§8 NN 特征保持、§14.7 训练环境 64 键上限）、`evidence/balance/econ-baseline-v7/README.md`（v7 基线）、`training-log.md`（boss-b1 配置与“NN Boss 不用桃李苑/金矿”诊断：TR2 §6、BFE、B2 §8、DIAG、CF）。

与规划 §5 的一处偏差：规划把 P3 写成“加 Boss 观测特征（当前费用/次数）→ 冷启动重训”。本任务按母代理要求**观测不变**（`AI_FEATURE_VERSION` 保持 1，不新增特征，避免作废 t1–t4 与 5 个内嵌模型、服务器模型库与每日一考声明）；加特征降为 §6 的替代方案 A5。

---

## 0. 摘要

| 项 | 状态 | 依据 |
|---|---|---|
| 训练环境接收 `econ.*` 固定覆盖（经 `env_args.params`，与 v7 补丁合并共 35 项 ≤ 64） | 已实现（原有能力）、已验证 | §2；`tools/train/tests/test_econ_train.py` |
| `econ.*` 不在默认随机化键集（C 端 `default_rand_keys` 只认 `ring./course./mine./shower.` 前缀 + 4 个移速/回能键，共 40 个） | 已验证（代码核对 + 逐位对照测试） | §2.2 |
| `rand_keys` 支持 `"@default"` 占位符，便于“默认 40 键 + 5 个 econ 键”（45 ≤ 64） | 已实现（`danmaku_vec.py`，默认行为不变）、已测试 | §2.3 |
| 训练模板 `tools/train/configs/boss-p3-econ.json` | 已写（econ 值为示意 40/150，待替换为 P2 选值） | §3 |
| Boss 训练冒烟（热启动 12 次更新、冷启动 16 次更新，env 4 线程 + torch 2 线程 + CUDA） | 已运行，rc=0 | §7 |
| 损失/回报/四招动作频率记录、`.udnn` 导出、`danmaku_eval` kind=model 装载 | 已验证 | §7 |
| 全量重训、停训判据的实测、长局 1024 种子评估 | **未做** | — |
| 12 线程（独占机器）吞吐、`max_ticks=36000` 训练吞吐 | **未测** | §5 |

一条冒烟期顺带得到的观察（16 种子、10 分钟、部署路径，**样本小，只作线索**）：现网 NN Boss `boss-b1_07630` 在 v7 + 四招 α=40‰、r=150 下仍然**完全不用桃李苑与金矿**（次数占比 0/29.7/0/70.3 对 t0，0/87.7/0/12.3 对 t2），对 t2 的中位击倒由 44.5 降到 16、16 局中 Boss 死亡由 6 升到 14（`evidence/train/p3-smoke/eval_smoke.txt`）。即：递增费只会削弱它，不会让它自己换招——这正是需要 P3 重训的理由，也提示热启动有锁死风险（§3.2）。

---

## 1. 起点事实（已核对，出处见括号）

- **boss-b1_07630 的来源**：配置 `tools/train/configs/boss-b1.json`——从头训练，2×128，1024 环境 × 128 步，CUDA，env OpenMP 12 线程，lr 6e-4→10%，熵 0.01→0.003，`randomize 0.5`、强化开、960×720、`max_ticks 7200`（2 分钟）、`student_mix 1000`；对手 = 核心脚本学生 0.2 + 学生阶段一 4 个检查点各 0.2；奖励为库默认 Boss 权重（`b_use` 全 0）。10 亿环境步 = 7630 次更新，约 3.3–3.5 小时（training-log TR2 §6、BFE）。模型 FNV-1a 3073173865，sha256 `4e3179c7…d45d4e`；网页内嵌副本 `apps/web/src/content/models/boss-b1_07630.udnn` 字节相同（本次 `sha256sum` 复核）。
- **“NN Boss 不用桃李苑/金矿”**：b1 第 40 次更新起 argmax 不再出这两招；b2（v7 补丁热启动续训 3 亿步）、v7-explore（熵 0.03 起热启动）都是 0；v7-fresh（冷启动）前 30 次更新确实在用（金矿第 21–30 次达每局 10.3），第 41/42 次降到 0.1 以下且不再回升（training-log DIAG §2）。出招掩码对照（CF）倾向于“NN 没学会用这两招”，而非“这两招数值上必然更弱”，结论为 inconclusive。
- **v7 基线**（1024 种子、10 分钟，econ-baseline-v7 README）：nn_b1_07630 四档合并次数占比 0/74.3/0/25.7；t0 P(击倒≥124) = 0.183 [0.160, 0.207]。

## 2. 训练环境对 `econ.*` 的支持

### 2.1 固定覆盖（原有能力，已验证）

`env_args.params` → `DmkEnvConfig.override_*` → `dmk_create` 里 `demo_param_set`（硬边界检查）→ `demo_config_validate`。`patch` 与 `params` 先合并（同键显式 `params` 优先），所以“v7 补丁 30 键 + econ 5 键 = 35 项”一次写入，≤ `DMK_MAX_OVERRIDES` 64。越界值（α=1001、r=701）在 `dmk_create` 被拒绝并抛 `ValueError`，不静默截断。α=0 时轨迹与不写 econ 键逐位相同（规格不变量 A 在训练环境路径上的复核）。

### 2.2 默认随机化键集不含 `econ.*`（已验证）

`tools/train/env/danmaku_env.c:234-247` 的 `default_rand_keys` 用 `strncmp(k, "ring.", 5)` 等前缀匹配；`econ.ring.escalation_permille` 以 `econ.` 开头，不匹配。当前 67 键表下默认键集 = 四招 36 键 + `boss.speed`、`student.speed`、`student.bullet_speed`、`energy.regen_per_sec` = 40 个。所以**现有配置（b1/b2/adapt）在新库下不会随机化 econ**；要随机化必须显式列出。

逐位对照（`test_python_default_matches_c_default`）：Boss 角色 6 环境 × 650 步、`randomize 1.0`、econ 基值 40/150，`rand_keys=None`（C 默认）与 `["@default"]`（Python 复写，不含 econ）三组输出逐字节相同；追加 5 个 econ 键后奖励序列不同。若 C 默认含 econ，前两者必然不同。

### 2.3 最小改动

| 文件 | 改动 | 默认行为 |
|---|---|---|
| `tools/train/danmaku_vec.py` | 新增 `DEFAULT_RAND_TOKEN = "@default"`、`default_rand_key_names()`（C 规则的 Python 复写）、`expand_rand_keys()`；`rand_keys` 列表里的 `"@default"` 原位展开 | `rand_keys=None` 仍传 −1 给 C 端；不含 `"@default"` 的列表原样处理 |
| `tools/train/scripts/launch.py` | 解释器：`DMK_TRAIN_PYTHON` 环境变量 > 仓库根 `.venv/Scripts/python.exe`（存在时）> `sys.executable` | 主目录有 `.venv` 时不变；工作树没有 `.venv`，原来会直接失败 |
| `tools/train/tests/test_econ_train.py`（新） | 4 个测试：默认键集 40 个且无 econ；C/Python 默认键集逐位一致；econ=0 恒等、α=1000 改变轨迹；越界拒绝、45 个随机化键可建环境、特征版本 1、Boss 观测 232 维 | — |
| `tools/train/configs/boss-p3-econ.json`（新） | P3 训练模板 | — |

`DMK_MAX_RAND_KEYS`/`DMK_MAX_OVERRIDES` 未改（规格 §14.7 已登记的限制；本方案只用 45 / 35 项，不需要改 `DmkEnvConfig` 布局）。`danmaku_env.c`、`danmaku_eval.c`、`packages/core/**` 均未改。

### 2.4 随机化强度只有一个

`build_episode_config` 对所有随机化键用同一个强度 s：`[base + s·(tune_min − base), base + s·(tune_max − base)]`。s=0.5、P2 基值 α=40 时 α ∈ [20, 95]，r=150 时 r ∈ [75, 225]（整数键四舍五入）；同时默认 40 键也在 v7 值周围 ±0.5 区间随机。econ 键排在默认键之后（ID 62..66），追加它们不改变前 40 个键抽到的值；但每个随机化键都从同一条逐局随机流 `slot->rng` 抽一次，之后用这条流的抽签（如学生 mix）会整体后移，所以与“只随机化默认键”的运行不是逐位可比的，只是同分布。若要 econ 单独用另一强度，需要改 C 端（`DmkEnvConfig` 布局），本方案不做。

## 3. 重训方案（规划，未运行）

### 3.1 观测与动作不变

- `AI_FEATURE_VERSION` = 1、Boss 观测 232 维、动作头 9×5×16 不变；t1–t4 与 5 个内嵌模型、服务器模型库保持可装入（冒烟中 `feature_version` 1、`obs_dim` 232 已核对）。
- 代价（规格 §8）：NN 看不到“当前价格/使用次数”，只能通过“四招可用位”与出招掩码感知——付不起时可用位翻 0、该招被掩掉。配置条件块（观测 216–231 维）只含**基础费**，不含 α/r。所以策略学到的是“对 α 分布的平均策略”，不能按 α 条件化。这是选择域随机化而不是精确拟合单一 α 的另一个理由（§3.3）。

### 3.2 热启动 vs 冷启动：先做两臂试点，再定一臂续训

| | 热启动（臂 W） | 冷启动（臂 C） |
|---|---|---|
| 起点 | b1_07630。首选 `init_from` 主目录 `tools/train/runs/boss-b1/ckpt/last.pt`（Actor+Critic，需母代理批准复制进工作树）；否则 `init_udnn` 内嵌 `.udnn`（只有 Actor，Critic 随机——冒烟用的是这条） | 随机初始化 |
| 优点 | 移动/瞄准/躲避已成熟；预算小（1.5 亿步试点） | 唯一在历史上“真的用过”桃李苑/金矿的路径（fresh 前 30 次更新）；不继承“课表+淋浴”吸引子 |
| 主要风险 | **探索锁死**：b2、explore 自第 2 次更新起两招为 0，全局熵 0.03 也拉不回（DIAG §2）。递增费只让课表/淋浴更常“付不起”，冒烟评估显示 b1 此时宁可少出招也不换招 | 历史上第 41 次更新就放弃两招（当时策略很差，信号噪声大）；全量预算大（3–5 亿步） |
| 超参（模板） | lr 3e-4→10%，熵 0.01→0.003，seed 51 | lr 6e-4→10%，熵 0.01→0.003，seed 52 |

做法：两臂**同时**跑试点（各 env 6 线程 + torch 2 线程，合计在 24 线程机器上可与评估并存），每 40 次更新看一次 §4 的锁死判据，试点结束（W 1.5 亿、C 3 亿步）后按 §4.3 选一臂续训到预算上限。理由：递增费改变了“课表/淋浴更划算”的前提，热启动是否会锁死无法先验判断，而两臂试点的成本（约 2 小时墙钟，§5）远小于押错一臂后的全量重跑。

Actor-only 热启动的一个注意点：冒烟里第 10–11 次更新熵由 2.36 升到 3.41、训练回报由 28.8 掉到 4.8（`evidence/train/p3-smoke/boss-p3-smoke/log.csv`；只 12 次更新、每次更新完成的局数 0–917 不等，不能下结论）。若正式运行复现这种早期漂移，优先改用 `init_from` 的 Actor+Critic，或前若干次更新只训 Critic（`ppo.py` 目前无此选项，需小改）。

### 3.3 econ.*：固定为 P2 值 + 局部域随机化

- **基值固定为 P2 选出的 (α_桃, α_课, α_金, α_淋, r)**，写进 `env_args.params`（模板中的 40/40/40/40/150 只是冒烟示意值）。
- **econ 5 键与默认 40 键一起以 s=0.5 随机化**（`rand_keys: ["@default", econ×5]`）。理由：(1) 观测里没有 α，策略不能按 α 条件化，宽一点的分布反而避免对单一价格表过拟合；(2) “扩招/调课”强化本来就在局内改变有效封顶与基础费，策略须对价格变化稳健；(3) P2 之后可能小调 α，稳健策略不必为每次微调重训；(4) 与 b1/b2 对其余参数的做法一致。
- 不做全域（s=1，α 0..150）：那等于训一个“无递增费也能打”的平均策略，偏离 v8 实际规则。
- 可选收尾（只在评估显示“在 P2 精确值上明显弱于随机化均值”时做）：最后 10–20% 步数把 `rand_keys` 改为 `["@default"]`（econ 固定）续训。
- 局长：b1 用 `max_ticks 7200`（2 分钟），而目标口径是 10 分钟长局——递增费随**本局累计次数**上涨，2 分钟局里 b1 对 t0 每局只出约 11 次淋浴、5 次课表（冒烟内置评估），策略见不到 3–10 分钟的高价阶段与 4 波以后的 8 人场面。**建议试点就用 `max_ticks 36000`**（与评估同口径；截断仍按 V(final_obs) 自举）。代价：每局 6000 决策步，前约 47 次更新（6000 决策步 ÷ 每次 128 步，推算）内训练端 `train_*` 指标主要来自 Boss 早死的短局（冒烟已见此偏差），且后期多学生的场面每步更慢（未测）。模板目前仍写 7200（与 b1 可比），开跑前由母代理二选一。

### 3.4 学生对手池

- t0 = 核心脚本学生（`script_prob`），t1/t2/t3 = 网页内嵌 `t1-s1_00080`、`t2-s1_00960`、`t3-s2_00400`（sha256 见模板）。模板：`script_prob 0.25`、`recency 0` → 四档各 0.25；`opp_groups 16`、`opp_refresh 5`。
- 不放 t4：留作**留出对手**检查过拟合（§4）。不放学生阶段一其余检查点：P3 目标是对“产品里的档位”稳健，而 b1 的联赛成员（s1_00320/01960）不在产品里。
- 按档位非均匀加权（例如推荐档 t0/t1 各 0.35）：`OpponentPool` 按内容哈希去重，复制文件不能加权；需要给 `league.py` 加“成员权重”参数（小改，未做）。在用户确认“系统推荐档位”分布前，均匀 0.25 是最少假设的选择。
- 内置评估环境不装对手，固定 t0 脚本学生、64 环境 argmax（与 b1/b2 同口径，便于画连续曲线）。

### 3.5 奖励不变

不传 `reward`：库默认 Boss 权重 `b_kill 1 / b_hit_student 0.2 / b_hit_taken −0.5 / b_death −3 / b_energy_waste −0.002 / b_use [0,0,0,0] / b_reject −0.01 / b_alive_tick 0`，Boss 无接近塑形。**不加“均匀使用”奖励（`b_use`）、不在训练或推理中强制选招**（规划 §7、`AGENTS.md`）。递增费是公开规则，由核心同样施加给真人 Boss；均匀与否是规则与策略共同的结果，不是被奖励塑造的。

## 4. 评估指标与停训判据

### 4.1 训练期（每次更新，`log.csv`，已在冒烟中确认有这些列）

`mean_return`、`policy_loss`、`value_loss`、`entropy`（三头之和，无单独的出招头熵）、`approx_kl`、`clipfrac`、`explained_var`；`train_use_ring/course/mine/shower`（采样策略每局接受次数）、`train_energy_*`（能量占比）、`train_kills`、`train_boss_dead`、`train_reject_rate`；每 `eval_every` 次另有 `eval_*`（argmax、t0 脚本学生、64 局）。

### 4.2 阶段评估（部署路径 `danmaku_eval`，与网页同核心、同挂接点）

- 每 160 次更新（约 2100 万步）：导出的 `.udnn` × t0–t3（+ 留出 t4）× 256 种子 × 36000 tick，同一 v8 参数（P2 值，不随机化）。
- 试点结束与最终验收：1024 种子 × t0–t3 × 10 分钟（与 econ-baseline-v7 同口径），同时跑 b1_07630 在同参数下作对照（配对种子）。
- 指标：
  1. **四招次数占比**（主）与能量占比（辅），逐档报告，不跨档/跨代理合并（基线 README 已指出合并会制造“看似进带”的假象）。
  2. **P(击倒≥124)**：把 NN Boss 当“参考玩家”，按学生档位分格报告达成/失败/未决三计数、[下界, 上界] 与 Wilson 外包（与 longrun 同法）。这是给平衡（P2 的 α 与档位推荐）用的读数，**不是训练目标**：不以“刚好 40%”为停训条件，否则等于按目标挑一个弱化检查点。
  3. **Boss 胜负曲线**：10 分钟内 Boss 死亡率、中位存活、每分钟击倒随更新数的曲线（内置评估每 40 次一点，部署评估每 160 次一点），与 b1_07630@同参数的水平线对照。
- 工具缺口：`tools/balance/longrun.py` 的 Boss 代理是写死的三个（`PROXIES`），P3 需要加“任意 `.udnn` 代理”参数；该文件当前正被搜索代理改动，本任务未碰。冒烟改用 `evidence/train/p3-smoke/eval_smoke.py` 直接组织 `danmaku_eval` 输入。

### 4.3 停训与选臂判据

| 判据 | 条件 | 动作 |
|---|---|---|
| S1 锁死 | 第 100 次更新以后，`train_use_ring + train_use_mine` 占四招接受次数 < 1% 连续 100 次更新 | 该臂停；记为“递增费下仍锁死”的证据；两臂都锁死 → §6 |
| S2 收敛 | 连续 3 次部署评估：t0/t2 每分钟击倒变化 < 3%，且各招次数占比变化 < 2 个百分点 | 停训，进入最终验收 |
| S3 预算 | 臂 W 3 亿步、臂 C 5 亿步 | 停训 |
| S4 退化保护 | 最终每分钟击倒在 t0–t2 任一档比 b1_07630@同参数低 > 15%，或留出 t4 上 Boss 死亡率比 t3 反常地低（过拟合池内对手） | 不采用该模型 |
| 选臂（试点末） | 先看 S1：未锁死者优先；都未锁死时取“四招中最低占比”更高者；仍相当时取每分钟击倒高者 | 选中臂续训到 S2/S3 |
| 验收目标 | 推荐档（t0，及用户指定的档）每招次数占比 20–30%；最低要求每招 ≥ 10%（否则与现状无实质区别） | 达不到 20–30% 时如实报告，并回到 P2 调 α（规划 §4 第 2 条：单计划锁使 20–30% 可能只能近似） |

## 5. 步数与本机耗时估算（实测吞吐 + 外推）

实测（本次冒烟，`summary.json` 与 `log.csv` 的 `sps` 列；env OpenMP 4 线程 + torch 2 线程 + CUDA（RTX 5070 Laptop），1024 × 128，`max_ticks 7200`，同机有搜索代理在跑）：

| 运行 | 更新 | 环境步 | 累计 sps（末次更新） | `time_s` | 墙钟（含启动与评估） |
|---|---|---|---|---|---|
| 热启动 `boss-p3-smoke` | 12 | 1,572,864 | 38,809 | 42.3 s | 50 s |
| 冷启动 `boss-p3-smoke-cold` | 16 | 2,097,152 | 40,438 | 54.1 s | 60 s |

外推（每次更新 131,072 步）：

| 预算 | 更新数 | 6 线程（实测 ≈3.9–4.0 万 sps） | 12 线程（b1 历史 6.5–8.0 万 sps，**本配置未测**） |
|---|---|---|---|
| 1.5 亿（臂 W 试点） | 1,145 | ≈ 1.0–1.1 小时 | ≈ 0.5–0.65 小时 |
| 3 亿（臂 C 试点 / 臂 W 上限） | 2,289 | ≈ 2.1 小时 | ≈ 1.0–1.3 小时 |
| 5 亿（臂 C 上限） | 3,815 | ≈ 3.5 小时 | ≈ 1.7–2.1 小时 |

- 两臂并行试点：各 6 线程，约 2.1 小时墙钟（受臂 C 3 亿步限制）；之后选中臂独占 12 线程续训。加上阶段评估（每次 1024 局 × 10 分钟约 1 分钟，规划 §6）与最终 1024 种子 × 5 档验收，**P3 全程约一晚（4–6 小时）**，与规划 §6“本机跑、不租”的结论一致。
- `max_ticks 36000` 的吞吐未测：后期 8 人场面子弹更多，每步可能更慢；开跑前用 200 次更新的短跑实测再更新本表。

## 6. 替代算法与切换条件

| 方案 | 内容 | 何时换用 | 代价/前提 |
|---|---|---|---|
| A1 出招头单独熵系数 | `ppo.py` 目前只有全局 `ent_coef`（三头熵之和）；给出招头单独系数（如 0.03→0.01）并单独记录出招头熵 | 臂 W 触发 S1 而臂 C 没有：说明是热启动后出招头过早确定 | 小改 `ppo.py`/`policy.py`，默认值保持现状；不改奖励 |
| A2 训练期动作掩码课程 | 前 20–30% 步数里，每次换对手时随机取一部分环境组只允许 {桃李苑, 金矿}（或轮流屏蔽课表/淋浴），比例线性降到 0；最终策略与评估不加掩码 | 两臂都 S1，且 CF 对照显示“强制使用时击倒近 0”——即策略从未学会这两招的瞄准/时机 | 环境需加逐环境掩码接口（C + Python）。**需母代理/用户确认**：它不进奖励、不进正式游戏，但属于训练期强制选招，与“不用强制均匀选招掩盖策略优势”的界线需明确 |
| A3 PBT（种群训练） | 4 个成员各 3 线程，突变 `ent_coef`/`lr`，按部署评估的每分钟击倒择优复制 | 试点两臂结果对超参高度敏感（例如两臂一锁一不锁且收敛水平差异大） | 吞吐分摊 4 份，墙钟约 ×1.5–2；需写编排脚本 |
| A4 联赛自博弈 | Boss 与学生交替训练（学生对新 Boss 再训，进池） | NN Boss 只会剥削 t1–t3 的固定弱点（S4 的 t4 留出检查失败） | 规划 P3 写“学生档位不重训，只做重标定”；重训学生会改变档位定义，**超出本阶段范围，需用户批准** |
| A5 新增观测特征 | Boss 观测加“当前有效费用/使用次数”，`AI_FEATURE_VERSION` 1→2，冷启动 | 两臂都 S1，且诊断显示策略在课表/淋浴“付不起”时宁可空转也不换招（冒烟里 b1 已有此迹象），即“看不到价格”是瓶颈 | 作废 t1–t4 与 5 个内嵌模型、服务器模型库与每日一考声明，需全量重训学生与 Boss（学生约 5.5 小时/档）；规划阶段 4 的决定 |

切换顺序建议：A1（最便宜）→ A2（需确认）→ A5（最贵、影响面最大）；A3、A4 视资源与范围另议。

## 7. 冒烟（已运行，2026-12-10 20:55–21:05）

### 7.1 命令（工作树根，Git Bash）

```bash
OUT=build/train-env-p3 bash tools/train/env/build.sh
# danmaku_env.dll sha256 22e2e039…63e9ba；danmaku_eval.exe sha256 057c45a9…c24b94
mkdir -p tools/train/runs/boss-p3-smoke/league && cp apps/web/src/content/models/t{1-s1_00080,2-s1_00960,3-s2_00400}.udnn tools/train/runs/boss-p3-smoke/league/
export DANMAKU_ENV_LIB=D:/ustc-danmaku-econ/build/train-env-p3/danmaku_env.dll \
       DMK_TRAIN_PYTHON=D:/ustc-danmaku/.venv/Scripts/python.exe OMP_NUM_THREADS=4
# 热启动（init_udnn = boss-b1_07630），12 次更新
D:/ustc-danmaku/.venv/Scripts/python.exe -B tools/train/scripts/launch.py tools/train/configs/boss-p3-econ.json --foreground \
  --out-dir tools/train/runs/boss-p3-smoke --name boss-p3-smoke --set torch_threads=2 --set total_steps=1572864 \
  --set eval_every=6 --set eval_envs=32 --set ckpt_every=6 --set print_every=1 --set opp_refresh=3 \
  --set league_dir='"tools/train/runs/boss-p3-smoke/league"' --set-env threads=4
# 冷启动，16 次更新（league 目录同样复制一份）
D:/ustc-danmaku/.venv/Scripts/python.exe -B tools/train/scripts/launch.py tools/train/configs/boss-p3-econ.json --foreground \
  --out-dir tools/train/runs/boss-p3-smoke-cold --name boss-p3-smoke-cold --set init_udnn=null --set lr=0.0006 --set seed=52 \
  --set torch_threads=2 --set total_steps=2097152 --set eval_every=8 --set eval_envs=32 --set ckpt_every=8 --set print_every=4 \
  --set opp_refresh=3 --set league_dir='"tools/train/runs/boss-p3-smoke-cold/league"' --set-env threads=4
# 部署路径装载（kind=model），16 种子 × 36000 tick × {t0, t2} × {econ 关, econ 开}，6 线程
D:/ustc-danmaku/.venv/Scripts/python.exe -B docs/final-sprint/evidence/train/p3-smoke/eval_smoke.py
```

参数：v7 补丁 `docs/final-sprint/evidence/balance/v7/patch_v7.json`（sha256 `964672d6…2761`）+ 四招 α=40‰、r=150‰（示意值），`randomize 0.5`、`rand_keys = @default + econ×5`（45 键）、强化开、960×720、`max_ticks 7200`；对手 t0 脚本 + t1–t3 各 0.25。

### 7.2 训练端记录（`evidence/train/p3-smoke/*/log.csv`）

热启动（`train_use_*` 为采样策略每局接受次数，桃/课/金/淋）：

| 更新 | 完成局 | 训练回报 | policy_loss | value_loss | 熵 | train_use | eval_use（32 局 argmax，t0） |
|---|---|---|---|---|---|---|---|
| 0 | — | — | — | — | — | — | 0 / 5.38 / 0 / 10.88（回报 50.66） |
| 6 | 20 | 5.24 | −0.0057 | 0.119 | 2.79 | 0 / 8.55 / 0 / 1.95 | 0 / 5.19 / 0 / 11.09（51.55） |
| 10 | 917 | 28.14 | −0.0036 | 0.088 | 3.19 | 0.002 / 11.82 / 0.001 / 5.68 | — |
| 12 | 0 | — | −0.0021 | 0.067 | 3.33 | — | 0 / 4.63 / 0 / 11.63（53.00） |

冷启动：第 1 次更新 train_use 1.41 / 0.85 / 1.53 / 0.03，第 16 次 4.05 / 0.92 / 7.41 / 0.40；熵 5.04 → 4.76；eval（t0）回报 −3.80 → −1.19，第 16 次 eval_use 10.62 / 1.16 / 2.00 / 0.19。与 fresh 历史一致：随机策略起步时四招都在用（本次只到第 16 次，未到历史上第 41 次的放弃点）。

导出：热启动 `models/boss_00006.udnn`、`boss_00012.udnn`（= `boss_last.udnn`，sha256 `332c11d0…eb01c4d`），导出最大相对误差 1.5e-6；冷启动 `boss_last.udnn` sha256 `420f52b9…9888fb`，相对误差 6.1e-7。

### 7.3 部署路径装载（`evidence/train/p3-smoke/eval_smoke.txt`，16 种子、10 分钟）

`danmaku_eval` 以 `boss.kind = "model"` 装载三份 `.udnn`，`setup.boss_kind = model`、`feature_version 1`，`boss_model_hash`：b1_07630 = 3073173865（与 training-log 记录一致）、热启动冒烟 = 2743676859、冷启动冒烟 = 2818772563。econ 开时配置哈希 t0 432822035、t2 2714364079（关时 1658368999 / 3097576795，与 v7 基线一致）。

| 模型 | econ | 档 | Boss 死亡 | 中位击倒 | 击倒≥124 | 次数占比 桃/课/金/淋 % | 每次实付 桃/课/金/淋 |
|---|---|---|---|---|---|---|---|
| b1_07630 | 关 | t0 | 16/16 | 87.5 | 3/16 | 0 / 23.0 / 0 / 77.0 | – / 54.0 / – / 82.0 |
| b1_07630 | 关 | t2 | 6/16 | 44.5 | 0/16 | 0 / 85.2 / 0 / 14.8 | – / 54.0 / – / 82.0 |
| b1_07630 | 开 | t0 | 16/16 | 64.5 | 3/16 | 0 / 29.7 / 0 / 70.3 | – / 66.7 / – / 87.8 |
| b1_07630 | 开 | t2 | 14/16 | 16 | 0/16 | 0 / 87.7 / 0 / 12.3 | – / 78.7 / – / 85.2 |
| 热启动冒烟 | 开 | t0 | 16/16 | 68 | 1/16 | 0 / 31.0 / 0 / 69.0 | – / 65.3 / – / 86.6 |
| 热启动冒烟 | 开 | t2 | 14/16 | 15.5 | 0/16 | 0 / 75.7 / 0 / 24.3 | – / 76.1 / – / 84.7 |
| 冷启动冒烟 | 开 | t0 | 16/16 | 2.5 | 0/16 | 77.3 / 12.7 / 10.1 / 0 | 46.4 / 58.7 / 14.1 / – |
| 冷启动冒烟 | 开 | t2 | 16/16 | 0 | 0/16 | 33.3 / 0 / 66.7 / 0 | 41.6 / – / 18.0 / – |

读法：b1_07630 econ 关 t0 的占比 0/23/0/77、3/16 与 1024 种子基线（0/25.3/0/74.7、0.183）同方向，说明装载路径正常。“每次实付”高于基础费，说明递增费在部署路径生效。冒烟模型只训练了 1.6–2.1 M 步，**其强弱与占比没有意义**；16 种子、NN 对 NN 近确定性（有效不同局少于 16），b1 在 econ 下变弱也只是线索。

### 7.4 测试

- `DANMAKU_ENV_LIB=build/train-env-p3/danmaku_env.dll python -m unittest discover tools/train/tests` → `Ran 137 tests … OK (skipped=4)`（含新增 4 个）；不设 `DANMAKU_ENV_LIB`（默认 `build/train-env/danmaku_env.dll`）同样 `Ran 137 tests … OK (skipped=4)`。
- 调整常量顺序后再跑 `test_econ_train test_danmaku_env test_patch_params` → `Ran 25 tests … OK (skipped=4)`。

## 8. 未做 / 未验证 / 待确认

- 全量训练、阶段评估与 1024 种子验收均未做；§4 判据的阈值（1%、3%、2pp、15%）是规划值，未经实测校准。
- 12 线程与 `max_ticks 36000` 下的吞吐未测。
- 待母代理确认：(1) 复制主目录 `tools/train/runs/boss-b1/ckpt/last.pt` 以便 Actor+Critic 热启动；(2) 训练局长 7200 还是 36000；(3) 推荐档位的权重分布（决定是否给 `league.py` 加成员权重）；(4) A2 掩码课程是否落在“强制选招”禁区。
- `build/train-env-p3/danmaku_eval.exe`（20:47 构建）编译时工作树的 `danmaku_eval.c` 可能已含搜索代理未提交的修改（该文件 20:53 最后一次被改，`git diff --stat` +46/−1）；冒烟只用了它的既有输出字段，`danmaku_env.dll` 的源 `danmaku_env.c` 自 HEAD 未变。
- 冒烟产物在被忽略的 `tools/train/runs/boss-p3-smoke*/` 与 `build/p3-scratch/`；入库副本（日志、配置、汇总、评估脚本与输出）在 `docs/final-sprint/evidence/train/p3-smoke/`。
- `longrun.py` 尚不能评估任意 `.udnn` Boss（§4.2）。
