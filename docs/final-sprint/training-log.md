# 训练日志（最终冲刺第一环）

状态说明沿用 `AGENTS.md`：**规划 / 已实现 / 已验证** 严格区分。本文只记录实际发生的事。
**本文所有对局数字都是 AI 虚拟玩家之间的对局（学生策略或脚本学生 对 脚本 Boss），不是真人数据。**

## TR1：吞吐基准与学生阶段一（2026-12-09）

### 1. 机器与软件

- Windows 11，24 逻辑核（`nproc` = 24）；NVIDIA GeForce RTX 5070 Laptop GPU 8 GB；PyTorch 2.11.0+cu128（`torch.cuda.is_available()` = True）。
- 环境动态库：`build/train-env/danmaku_env.dll`（任务 E 修复“块内新出生学生”后于 03:17 构建，源文件最晚修改 03:16）。启动时复制到 `tools/train/runs/student-s1/bin/danmaku_env.dll`，sha256 `c031481670c770ba47fc47beeac450aa5b167df2c0c4eb7d187fa137f90aac50`，训练进程经 `DANMAKU_ENV_LIB` 只加载这份副本，别的任务重建 `build/train-env` 不影响本次训练。
- 训练期间同一台机器上还有其他子代理在跑构建与浏览器测试，下面的吞吐受其影响，不是独占机器的数字。

### 2. 吞吐基准与预算

**任务 E 实测（环境本身，不含 PPO）**：N=256、24 线程，学生 90,143 决策步/秒，Boss 378,916 决策步/秒（1 决策步 = 6 tick）。

**本任务实测（PPO 端到端，含 rollout、GPU/CPU 前向、PPO 更新）**：学生角色，`randomize=0.5`、强化开，每项 4 次更新、不评估，取第 4 次更新时的累计 sps（环境步/秒）：

| 设备 | num_envs × horizon | torch 线程 | sps |
|---|---|---|---|
| cpu | 256 × 128 | 4 | 18,166 |
| cuda | 256 × 128 | 4 | 26,954 |
| cpu | 512 × 128 | 8 | 32,660 |
| cuda | 512 × 128 | 4 | 46,422 |
| cuda | 1024 × 128 | 4 | 63,876 |
| cuda | 1024 × 128 | 8 | 67,074 |
| cuda | 2048 × 64 | 4 | 76,545 |

结论：用 **cuda**（同规模比 cpu 快约 1.4–1.5 倍），定 1024 × 128（每次更新 131,072 环境步）。2048 × 64 更快但每环境滚动更短、只测了 4 次更新，没有用。含留出评估的持续吞吐：试跑 53.0k / 58.4k，正式运行前 120 次更新 59.3k 环境步/秒。

**预算**（规划）：今晚到明早约 8 小时 ≈ 28,800 秒，按 5.5–5.9 万环境步/秒约 16 亿环境步可用。学生阶段一定为 **12 亿环境步**（约 5.6–6 小时），预计 09:30 前后结束，留出约 1.5 小时余量（其他任务占 CPU 时会变慢），明天白天把机器留给 Boss 阶段与联赛。Boss 阶段的 PPO 端到端吞吐**本轮没有测**（训练占着 CPU，测了两边数字都不准）；只知道 Boss 环境本身比学生快约 4.2 倍（E 的数字），实际以明天的基准为准。

### 3. 学生阶段一配置

配置文件 `tools/train/configs/student-s1.json`，由 `tools/train/scripts/launch.py` 拼成 `python -m tools.train.ppo` 命令（实际命令行记录在运行目录的 `launch.json`，生效配置在 `config.used.json`）。

- 共享策略 PPO（`tools/train/ppo.py`，未改动），Actor 与 Critic 各自 2×128 ReLU MLP；学生 8 槽带存活掩码，动作头 9。
- 对手：脚本 Boss（`boss_ai_choose` kind 0，环境默认，不传 `--league-dir`）。
- 环境参数：`randomize=0.5`（中等强度：以默认值为中心、取调参区间的一半宽度，默认 40 个键）、`perks=true`（强化由 C 内脚本 Boss 选）、`field=[960,720]`、`max_ticks=7200`（每局 2 分钟截断）、`frame_skip=6`、`threads=0`（OpenMP 默认 24）。
- 奖励：danmaku_env 默认权重（`s_alive_tick 0.002`、`s_hit_boss 1`、`s_hit_taken -0.5`、`s_knockdown -1`、`s_boss_death 3`），未调。
- 超参：`num_envs 1024`、`horizon 128`、`lr 6e-4` 线性退火到 10%、`gamma 0.99`、`gae_lambda 0.95`、`clip 0.2`、`ent_coef 0.01 → 0.003` 线性退火、`vf_coef 0.5`、`max_grad_norm 0.5`、`epochs 4`、`minibatches 16`、`target_kl 0.05`（只作保险）、`seed 1`、`device cuda`、`torch_threads 4`。
- 产物节奏：每 20 次更新（2,621,440 环境步）存检查点并导出 UDNN1（`models/student_XXXXX.udnn`，编号 = 更新号，步数 = 编号 × 131,072）；每 40 次更新做一次留出评估；`log.csv` 每次更新一行并立即 flush。

### 4. 种子划分

| 用途 | 种子 | 说明 |
|---|---|---|
| 训练 | reset 种子 1 | 第 i 个环境第 k 局的世界种子 = `mix3(1, i, k)`（64 位哈希） |
| PPO 内置留出评估 | reset 种子 1000000007 | `ppo.py` 的 `EVAL_SEED_BASE`（写死，不可配置）；64 个评估环境各 1 局、argmax、脚本 Boss；与训练使用同样的 env_args（含 0.5 随机化） |
| 独立留出评估 | 世界种子 2000001–2000064 | `tools/train/scripts/eval_student.py` 与 `danmaku_eval` 直接用作世界种子；默认配置（不随机化）、强化开、7200 tick |

训练世界种子由 64 位哈希派生，从不直接使用小整数，与 2000001–2000064 重合的概率可忽略（没有逐一核对）。

### 5. 小规模试跑（真实数字）

两次试跑都用上面的配置，只改总步数与以下超参；评估每 20 次更新一次（PPO 内置留出评估，随机化 0.5）。

| | trial1 | trial2 |
|---|---|---|
| lr / minibatches | 3e-4 / 8 | 6e-4 / 16 |
| 总环境步 / 用时 | 55,050,240 / 1039 秒 | 26,214,400 / 452 秒 |
| 持续 sps | 53,005 | 58,402 |
| 评估回报 @0 | −33.73 | −33.73 |
| 评估回报 @约 2,621,440 步 | −16.99 | −15.63 |
| 评估回报 @约 10,485,760 步 | −16.16 | 2.70 |
| 评估回报 @约 20,971,520 步 | −14.62 | 4.97 |
| 评估回报 末次 | −1.01（55.1M 步） | 5.23（26.2M 步） |
| 评估：每局（2 分钟）击倒 @0 → 末次 | 60.81 → 15.20 | 60.81 → 5.47 |
| 熵（ln 9 = 2.197 起） | 2.195 → 1.078 | 2.192 → 0.977 |
| approx_kl 中位数 / 最大 | 0.00109 / 0.00540 | 0.00241 / 0.00697 |
| explained_var（第 20 次更新后） | 0.72–0.79 | 0.73–0.78 |

结论：两者回报都持续上升，KL 小、未触发 `target_kl`，熵平稳下降、没有塌到 0；trial2 学得快得多（约 10M 步就超过 trial1 在 55M 步的水平），正式运行采用 **lr 6e-4、minibatches 16**。

**独立留出评估**（`eval_student.py`，世界种子 2000001–2000064，默认配置，脚本 Boss；“存活”= 每名学生从出生到被击倒的时间，2 分钟截断时仍活着的按截断计入）：

| 学生策略 | 平均存活（秒） | 每分钟击倒（训练环境路径） | 每分钟击倒（`danmaku_eval` 部署路径） | 学生对 Boss 的命中（每局） |
|---|---|---|---|---|
| 核心脚本学生（`danmaku_eval` 脚本档） | — | — | 21.20 | 0.031 |
| 全部站住 | 5.5 | 37.30 | — | 0.016 |
| 均匀随机 | 6.2 | 31.80 | — | 0.109 |
| trial1 末次（55M 步） | 16.9 | 7.78 | 6.90 | 0 |
| trial2 末次（26M 步） | 35.3 | 2.47 | 1.77 | 0 |
| 正式运行 `student_00080`（10.5M 步） | 23.4 | 4.75 | 4.31 | 0 |

两条路径数字不同是预期的：训练环境路径里新出生学生会站住到第一次被报告（任务 E 的设计），部署路径用核心挂接点逐 tick 推理。

### 6. 正式训练（已启动，进行中）

- 启动：2026-12-09 03:50:59（+08:00），`.venv/Scripts/python.exe tools/train/scripts/launch.py tools/train/configs/student-s1.json`。以 `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB` 分离启动（`launch.json` 中 `breakaway_from_job: true`），不依赖启动它的会话。
- **PID 42860**（venv 的 `python.exe` 启动器；真正的解释器是它的子进程，停止时要结束整个进程树）。
- 目录 `tools/train/runs/student-s1/`：`train.log`（stdout+stderr）、`log.csv`、`ckpt/`、`models/`、`launch.json`、`config.used.json`、`bin/`。
- 总 9,156 次更新（1,200,095,232 环境步）。03:56 左右状态：第 148 次更新、19.4M 步、累计 59.5k sps，`status` 估计约 09:27 完成（会随机器负载变化）。
- 启动后观察到的评估（PPO 内置留出评估，64 局）：

| 更新 | 环境步 | 评估回报 | 每局击倒 | 学生受击 | Boss 受击 |
|---|---|---|---|---|---|
| 0 | 0 | −33.73 | 60.81 | 185.7 | 0.359 |
| 40 | 5,242,880 | −10.59 | 31.48 | 97.0 | 0.031 |
| 80 | 10,485,760 | 2.88 | 9.30 | 30.7 | 0 |
| 120 | 15,728,640 | 4.02 | 7.02 | 23.2 | 0 |

**查看**：

```bash
bash tools/train/scripts/status.sh                         # 默认 tools/train/runs/student-s1
bash tools/train/scripts/status.sh tools/train/runs/student-s1 --evals 10
.venv/Scripts/python.exe -m tools.train.plot_curves tools/train/runs/student-s1/log.csv --out tools/train/runs/student-s1/curves.png
```

**停止与续训**：

```bash
bash tools/train/scripts/stop.sh                           # 等价于 taskkill /PID 42860 /T /F
.venv/Scripts/python.exe tools/train/scripts/launch.py tools/train/configs/student-s1.json --resume   # 从 ckpt/last.pt 续训（不保证逐位复现）
```

强行结束时 `ckpt/last.pt` 可能正好写了一半；编号检查点 `ckpt/ckpt_XXXXX.pt` 与 `models/student_XXXXX.udnn` 是完整的。

**留出评估任一导出模型**：

```bash
.venv/Scripts/python.exe tools/train/scripts/eval_student.py --model tools/train/runs/student-s1/models/student_XXXXX.udnn \
    --first-seed 2000001 --count 64 --c-eval --out tools/train/runs/heldout/s1_XXXXX.json
```

### 7. UDNN1 读回与 C 侧加载（已验证）

对正式运行导出的 `models/student_00080.udnn`（sha256 `12ea1bb2…5d25a27`，142,952 字节）：

- `udnn.read_udnn`：role 0、feature_version 1、obs_dim 140、hidden [128, 128]、heads [9]；随机输入下 blas 与逐项（与 C 同序）前向最大差 7.6e-6，全部有限。
- `danmaku_eval`（C 侧 `ai_model_load` 装入全局学生槽，`student.nn_mix_permille = 1000`）：退出码 0，`student_policy: "nn"`、`student_model_hash 3885994504`，64 局跑完（结果见上表最后一行）。
- 反例：把同一文件第 4 字节（版本号）改坏，`danmaku_eval` 报 `student model of tier bad rejected by ai_model_load`，退出码 2。说明加载确实经过校验。
- 另核对 trial2 的 `ckpt_00200.pt` 与 `student_00200.udnn`：Actor 三层权重与偏置逐位相同。`ppo.py` 在 trial2 结束时打印过一次“UDNN1 导出误差 1.14e-05 >= 1e-5”警告；该误差是 CUDA 上的 PyTorch 前向与 numpy 前向的浮点求和顺序差（logits 最大绝对值约 47，相对误差约 2e-7），不是导出错误。

### 8. 观察到的问题（未处理）

- **学生几乎打不到 Boss**：脚本学生每局（2 分钟）对 Boss 命中 0.031 次，训练后的策略为 0；`s_hit_boss` 奖励几乎从不触发，学生阶段一实际只学会了躲避。结果是 Boss 永远不死，“难度”只体现在击倒数（GPA）上。是否要加接近 Boss 的塑形奖励或改训练目标，需要母代理定（会改动 `tools/train/env/` 的奖励项，不在本任务所有权内）。
- 难度档（第 0 届 = 脚本，往后三届）尚未挑选：正式运行结束后按留出评估的每分钟击倒在 `models/` 里挑 3–4 个检查点。参考：脚本学生 21.2、正式运行第 80 次更新 4.3（部署路径，每分钟击倒）。早期检查点每 20 次更新一个，足够细。
- 正式运行的 Boss 阶段吞吐、最终结果、曲线图都还没有；需等训练结束后补记。

## 阶段一问题与修正（任务 E2，2026-12-09）

本节所有对局同样是 **AI 虚拟玩家对局，不是真人数据**；“拟人化”Boss 预设只是意图，没有真人 Boss 数据可对照。阶段一正式训练（PID 42860，`tools/train/runs/student-s1/`）全程未被停止或改动，它加载的是运行目录 `bin/` 里的动态库副本，本任务的源码改动与重建不影响它。

### 1. 问题与原因

- 现象（TR1 第 8 节）：脚本学生每局命中原脚本 Boss 0.031 次，阶段一策略为 0；`s_hit_boss` 几乎从不触发，学生只学会躲。
- 原因（核对代码与参数）：Boss 移速 270 px/s 大于学生弹速 260 px/s；学生每 1.3 s 自动朝 Boss **当前位置**发一发直线弹（不提前量）；原脚本 Boss 每 0.1 s 对所有学生弹做 0.6 s 的弹道外推再选移动。只要持续这样躲，直线弹基本打不中。训练对手只有这一个 Boss，所以命中奖励几乎没有信号。
- 新发现（本任务评估）：阶段一第 920 次更新的模型（`student_00920`，约 1.21 亿环境步）面对下文的弱化 Boss **已经能打中**：对 novice 预设每局命中 5.19（训练环境路径）/ 5.42（部署路径）次、64 局中 Boss 死亡 36 / 49 局，与核心脚本学生对 novice 的 6.25 次接近，而它被击倒的速度远低于脚本学生（每分钟 0.53 对 13.14，部署路径）。也就是说“打不到”主要是对手过强造成的；对原脚本 Boss 仍是 0。

### 2. 修正（已实现）

1. **可调强度脚本 Boss**（`packages/core/ai/boss_ai.h/.c`，附加接口）：`BossAiTuning`（`dodge_prob` 躲弹计算概率、`reaction_decisions` 反应延迟、`aim_noise_deg` 瞄准偏转、`move_noise` 随机走位、`attack_rate` 每决策出手概率）、`boss_ai_tuning_default`、`boss_ai_tuning_preset`（0 script / 1 skilled / 2 casual / 3 novice）、`boss_ai_choose_ex`。`boss_ai_choose` 本身没改；`_ex` 在默认值下与它逐 tick 输出一致、不多抽随机数（`test_ai_boss` 3 种子 × 2 kind × 6000 tick 逐 tick 对照，`BossAiState` 逐字节相同）。`BossAiState` 末尾追加了反应延迟队列两个字段（只在非默认 tuning 下读写；契约 §3.7 里的结构体定义因此多了两个字段，需母代理同步契约文本）。预设按“核心脚本学生能打中多少”粗调（`danmaku_eval`，3 人首波、默认配置、强化开、2 分钟截断、世界种子 2000001–2000064）：

   | 预设 | 躲弹 / 瞄准偏转 / 乱走 / 出手 | 脚本学生每局命中 | Boss 死亡局数 | Boss 每分钟击倒 |
   |---|---|---|---|---|
   | script | 1 / 0° / 0 / 1 | 0.031 | 0/64 | 21.20 |
   | skilled | 0.97 / ±6° / 0.03 / 0.5 | 2.156 | 1/64 | 21.10 |
   | casual | 0.93 / ±12° / 0.06 / 0.25 | 4.484 | 17/64 | 18.87 |
   | novice | 0.85 / ±20° / 0.15 / 0.12 | 6.250 | 56/64 | 13.14 |

   粗调中观察到旋钮非常敏感：单独把躲弹概率设 0.8，Boss 64 局中 41 局被打死；单独加 1 个决策（0.1 s）的反应延迟，59/64 局被打死。所以预设里躲弹概率都靠近 1、反应延迟都为 0（旋钮保留）。
2. **训练环境对手混合**（`tools/train/env/danmaku_env.c`，新函数 `dmk_set_boss_mix` 等；Python `boss_mix=` / `boss_preset=`）：每局开始按权重抽一个预设（由对局种子派生的独立随机流，不动参数随机化与学生混合抽签流）；每局指标新增 `boss_preset`；评估可固定预设（`boss_preset="novice"`、`danmaku_eval` 的 `boss.preset` / `boss.tuning`、新脚本 `tools/train/env/eval_presets.py`）。**环境默认仍关闭**（每局原脚本），以免改变 `eval_student.py` 等已有工具“脚本 Boss”的含义；`student-s2.json` 显式使用 novice 0.3 / casual 0.3 / skilled 0.2 / script 0.2（`DEFAULT_BOSS_MIX`）。
3. **奖励**：新增势能型接近塑形 `γΦ(s') − Φ(s)`，`Φ = −w × 学生到 Boss 距离 / 场地对角线`，学生倒下或 Boss 死亡时 `Φ(s') = 0`，截断用实际值；默认 `w = 0.25`、`γ = 0.99`（`shaping_gamma` 必须等于训练 gamma）。`s_hit_boss` 默认 1.0 → 2.0。取值理由见 `tools/train/env/README.md` §4.1–4.2（塑形每步不超过存活奖励约 1/4、整条命封顶 0.25；γ = 0.99 的约 10 s 视野下，为一次命中多挨一发的代价约 1.2，命中奖励 2.0 时“每多挨一发能多打中约 0.6 发”就划算）。塑形权重不在 `DmkRewardWeights` 结构体里（经 `dmk_set_shaping` 传入，Python 照样写在 `reward` 里），结构体布局与 ABI 1 不变，旧配置文件照常加载；旧动态库（如 `student-s1/bin/` 的副本）不给新参数时也照常加载。**注意**：新库的默认奖励已变，用新库重跑 `student-s1.json` 不再等于阶段一当时的奖励（复现请显式写 `reward: {"s_hit_boss": 1.0, "s_approach": 0}` 或用运行目录的库副本）。
4. **`ppo.py` 导出一致性**：警告改为相对误差 `|Δ| > 1e-5 × max(1, 同一头同一行 logits 的最大绝对值)`；绝对误差仍记在 `summary["export_max_error"]`，相对误差记在 `export_max_rel_error`。训练逻辑未改。依据：阶段一模型 logits 最大约 160，CUDA 与 numpy 前向的绝对差 3e-5–6e-5；最初试的“逐元素 ÷ max(1, |logit|)”在试跑 1 中仍报了 4 次（1.01e-5–1.89e-5，相消处的小 logit），改成按行量级后，对试跑 1 的 `ckpt_00300/00340` 与阶段一 `ckpt_00920` 为 0.86e-6–1.68e-6（试跑 2 用的已是按行版本，0 次警告）；回归测试 `test_export_relative_tolerance` 确认交换两个输出偏置的错误导出 > 1e-2。
5. **`tools/train/configs/student-s2.json`**：除 `seed 2`、`init_udnn`（热启动 Actor）、`total_steps 3 亿`（占位）与上面的对手混合/塑形/命中权重外同 `student-s1`。**未启动正式训练。**

### 3. 短试跑（2 次，真实数字）

两次都用 `launch.py tools/train/configs/student-s2.json --foreground` 加覆盖：`num_envs 256`、`torch_threads 2`、`threads 8`（OpenMP）、`eval_every 0`、`total_steps 20,971,520`（只为定学习率退火进度），从同一个阶段一模型热启动（`student_00920.udnn` 复制为 `tools/train/runs/e2/base_s1_00920.udnn`，sha256 `c54eda8a…b1ac2abf`），都在第 340 次更新（11,141,120 环境步）的检查点写出后手动结束（`taskkill /T` 只针对试跑自己的进程树）。

| | 试跑 1（修正） | 试跑 2（对照） |
|---|---|---|
| 设置 | 对手混合 0.3/0.3/0.2/0.2 + 塑形 w 0.25 + `s_hit_boss` 2.0 | 阶段一设置：只对原脚本、`s_hit_boss` 1.0、无塑形 |
| 运行目录 | `tools/train/runs/e2/trial1/` | `tools/train/runs/e2/trial2-control/` |
| 时间 | 04:26:17–04:34:57（约 8.7 分钟） | 04:36:19–04:45:24（约 9.1 分钟） |
| 吞吐 | 21,750 环境步/秒 | 20,722 环境步/秒 |

阶段一正式训练同期吞吐（按其 `log.csv` 计算）：试跑前 04:10–04:24 为 61,156，试跑 1 期间 61,218，试跑 2 期间 61,191 环境步/秒，没有可见影响。

留出评估：`tools/train/env/eval_presets.py --presets novice casual skilled script --c-eval`，世界种子 2000001–2000064，默认配置（不随机化）、强化开、2 分钟截断。“命中”= Boss 有效受击（全部学生合计）；训练环境路径另给每分钟命中与学生平均存活（截断时仍活着的按截断计入）；部署路径 = `danmaku_eval` 由核心挂接点逐 tick 推理。结果 JSON 在 `tools/train/runs/e2/eval_*.json`。

| 模型 | Boss 预设 | 每局命中（环境 / 部署） | 每分钟命中（环境） | Boss 死亡局数（环境 / 部署） | Boss 每分钟击倒（环境 / 部署） | 学生平均存活（秒） |
|---|---|---|---|---|---|---|
| 阶段一 00920（基线） | novice | 5.188 / 5.422 | 3.351 | 36 / 49 | 1.26 / 0.53 | 53.5 |
| 试跑 1 00340 | novice | 5.312 / 5.781 | 3.720 | 41 / 53 | 1.09 / 0.64 | 54.0 |
| 试跑 2 对照 00340 | novice | 4.953 / 5.188 | 3.109 | 37 / 37 | 1.27 / 0.67 | 52.1 |
| 阶段一 00920（基线） | casual | 1.969 / 2.672 | 0.984 | 1 / 3 | 1.29 / 0.61 | 56.9 |
| 试跑 1 00340 | casual | 2.469 / 2.953 | 1.266 | 3 / 6 | 1.27 / 0.60 | 60.6 |
| 试跑 2 对照 00340 | casual | 2.359 / 2.406 | 1.186 | 2 / 1 | 1.34 / 0.81 | 57.1 |
| 阶段一 00920（基线） | skilled | 1.062 / 1.031 | 0.531 | 0 / 0 | 0.98 / 0.46 | 70.0 |
| 试跑 1 00340 | skilled | 1.047 / 1.312 | 0.523 | 0 / 0 | 1.16 / 0.50 | 64.6 |
| 试跑 2 对照 00340 | skilled | 0.938 / 0.859 | 0.469 | 0 / 0 | 1.12 / 0.64 | 65.1 |
| 阶段一 00920（基线） | script | 0 / 0 | 0 | 0 / 0 | 0.52 / 0.30 | 102.1 |
| 试跑 1 00340 | script | 0 / 0 | 0 | 0 / 0 | 0.84 / 0.30 | 78.7 |
| 试跑 2 对照 00340 | script | 0 / 0 | 0 | 0 / 0 | 0.90 / 0.71 | 68.9 |

同一批种子上的核心脚本学生（对照）：novice 6.250 / 56、casual 4.484 / 17、skilled 2.156 / 1、script 0.031 / 0（每局命中 / Boss 死亡局数，部署路径）。

结论（只就这两次约 9 分钟、1,114 万环境步的试跑而言）：

- 对弱化 Boss，修正后的命中**有所上升**：相对同预算的对照，novice 每分钟命中 3.72 对 3.11、部署路径 Boss 死亡 53 对 37 局；casual 每局命中 2.47 / 2.95 对 2.36 / 2.41；skilled 部署路径 1.31 对 0.86。相对基线也上升（novice 部署 Boss 死亡 49 → 53）。幅度不大，64 局的波动不小（skilled 训练环境路径基本持平），不能当作已经解决。
- 对原脚本 Boss，三者命中都是 **0**；原脚本 Boss 对核心脚本学生也只有 0.031 次/局，短试跑不可能改变这一点。原脚本 Boss 是否该作为“难度上限”的对手、以及真人 Boss 实际落在哪个预设附近，需要真人试玩数据，目前没有。
- 两个试跑对原脚本 Boss 的存活都**变差**（平均存活 102 s → 79 / 69 s，训练环境路径每分钟击倒 0.52 → 0.84 / 0.90），连只是继续阶段一设置的对照也一样。推测原因是热启动只装 Actor、Critic 重新随机初始化，加上学习率从 6e-4 重新开始退火，前几百次更新扰动了已学好的躲避；这是推测，没有单独做消融。

### 4. 验证（本任务实际运行）

- `npm.cmd run build:native`：CTest 23/23 通过；`test_ai_boss` 32,842 项检查 0 失败（输出：`tuning presets, boss hits by script students over 6 x 7200 ticks: script=0 skilled=19 novice=39`）。
- `bash .sprint-logs/check-golden.sh`：46 项全 PASS（默认路径行为未变）。
- `bash tools/train/env/build.sh`：无警告。
- `.venv/Scripts/python.exe -m unittest discover tools/train/tests`：51 项全过（新增 `test_boss_mix_presets`、`test_approach_shaping`、`test_evaluator_boss_preset`、`test_export_relative_tolerance`）。
- 没有跑：网页/Wasm 构建（`boss_ai.c` 在核心清单里，重建 Wasm 会带上新函数；默认路径逐 tick 不变已由上面的对照测试与黄金守门证明）、全量 `npm test`、Linux 构建。

#### 4.1 独立验证与修复（任务 E2 验证代理，2026-12-09）

重跑结果：`npm.cmd run build:native` CTest 23/23；`test_ai_boss` 32,842 项 0 失败；`check-golden.sh` PASS=46 FAIL=0；`build.sh` 0 条警告；Python 单元测试 51 项 OK（修复前后各跑一次）。

审查结论：默认 tuning / NULL / script 预设下 `boss_ai_choose_ex` 不多抽随机数（四个旋钮都只在偏离默认时抽签），逐 tick 对照测试覆盖；对手预设只用对局种子派生的独立流（`mix3(world_seed, …)`）与 `BossAiState.serial`；新接口全为新增函数，`DmkEnvConfig`/`DmkRewardWeights` 布局不变；`BossAiState` 只在仓库内部按值使用（含 `packages/wasm/demo_bridge.c` 的静态变量），不跨 ABI。

探针（核心脚本学生 vs 脚本 Boss，`danmaku_eval`，世界种子 3000001–3000032，7200 tick，强化开；AI 虚拟玩家，不是真人数据）：script 预设每局 Boss 受击 0.094、Boss 死亡 0/32、Boss 平均存活 7200 tick；novice 预设每局受击 6.344、Boss 死亡 28/32、平均存活 4793 tick。同输入各跑两次输出 JSON sha256 相同（script `0f3f602eced53bc7…`、novice `9a022009025598d1…`）。训练环境（32 环境，s2 的混合/塑形/奖励设置，随机动作 1500 步）：同种子两次、8 线程与 1 线程的观测/奖励/done 哈希都相同（`0da95eb7145c6041`），换种子不同；96 局的预设计数 script/skilled/casual/novice = 18/20/30/28。

修复：

1. **塑形 Φ(s') 在槽复用回退时与训练器的延续判定不一致**（审查 `assign_agents` 与 `ppo.compute_gae` 发现）。训练器只在“局未结束且该槽在 s' 仍报告存活”时自举延续；原实现按步前学生 ID 取 Φ(s')，学生倒下就取 0。正常倒下时槽在 s' 不报告，两者一致；但槽复用回退（8 个槽同一步全倒、新波次同时出生）会在同一步把槽换成新学生，训练器视为延续，原实现仍取 0，使这条轨迹的塑形和多出 `−Φ(新学生)`，不再是势能型。改为 Φ(s') 取该槽在 s' 的报告占用者（`slot->reported_id`），不报告取 0；Boss 死亡时势能函数本身返回 0。`test_approach_shaping` 同步改成按槽占用者核对。复用回退很少见：修复前后上面的环境探针哈希完全相同，说明该探针中没有出现回退，除此之外行为不变。
2. `danmaku_eval` 的 `boss.tuning.reaction_decisions` 先 `(int32_t)` 转换再由核心夹紧，越界 double（如 1e12）转换是未定义行为。改为先在 double 上夹到 0..`BOSS_AI_MAX_REACTION`；1e12 现在报告为 8。

仍未处理：`shaping_gamma` 不会自动跟随 `ppo.gamma`（只在配置里写成一致，`ppo.py` 不在本修复的所有权内）。

### 5. 遗留与建议（未处理）

- 正式的学生阶段二尚未启动。启动前：把 `init_udnn` 换成阶段一最终导出的固定编号文件并记录 sha256；按当时机器安排定 `total_steps`。
- 热启动建议连 Critic 一起：需要给 `ppo.py` 加一个只加载 `policy` state_dict（不恢复优化器、更新号与学习率进度）的 `--init-from ckpt.pt`；本任务按要求没有改 `ppo.py` 的训练逻辑。现有 `--resume` 会连同更新号/优化器/学习率进度一起恢复，且只认 `out_dir/ckpt/last.pt`，不适合作热启动。也可考虑热启动时把 `lr` 降到 2e-4–3e-4。
- 契约 §3.7 的 `BossAiState` 定义需补上追加的两个字段，并登记 `boss_ai_choose_ex` / `BossAiTuning` / 预设接口（`docs/final-sprint/CONTRACT.md`、`docs/final-sprint/ai-features.md` 不在本任务所有权内）。
- 预设强度只按脚本学生粗调；若后续有真人 Boss 试玩记录，应按真人的受击率重新标定预设与混合权重。
