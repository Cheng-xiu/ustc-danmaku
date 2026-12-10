# tools/train/env：C 批量训练环境与评估器（任务 E）

状态说明（沿用 `AGENTS.md`）：本目录的内容均已**实现**；“验证”一节列出本轮实际运行过的命令与数字，没有列出的就是没验证过。所有对局数据都是 **AI 虚拟玩家**（脚本或模型）之间的对局，不是真人数据。

接口依据：`docs/final-sprint/CONTRACT.md` §8（含第 1 次修订）、§3.2 补丁顺序、§3.3 扩展步进、§3.7 AI；VecEnv 协议以 `tools/train/vecenv.py` 为准。

| 文件 | 作用 |
|---|---|
| `danmaku_env.h/.c` | 批量环境动态库：N 个独立对局，OpenMP 并行步进，6 tick 帧跳步、自动重置、参数随机化、C 内奖励合成、逐环境对手模型 |
| `danmaku_eval.c` | 评估器 `danmaku_eval`：JSON 输入，C 内多线程跑完整对局，JSON 输出指标 |
| `build.sh` | 构建脚本（Git Bash / Linux 通用） |
| `../danmaku_vec.py` | ctypes 适配器，实现 `VecEnv`，`make_env` 供 `python -m tools.train.ppo --env danmaku` |
| `../tests/test_danmaku_env.py` | unittest |

## 1. 构建

```bash
bash tools/train/env/build.sh
```

- 直接编译 `packages/core/sources.txt` 列出的全部核心源文件（脚本逐行读取该清单，不另抄），外加 `danmaku_env.c`；参数 `-std=c11 -O2 -ffp-contract=off -fopenmp`。
- Windows（MinGW GCC 8.1，脚本自动找 `D:/mingw64/mingw64/bin/gcc.exe`，也可 `CC=...` 指定）：产物 `build/train-env/danmaku_env.dll`、`build/train-env/danmaku_eval.exe`。OpenMP/GCC 运行库静态链接，产物只依赖 `KERNEL32/msvcrt/USER32`，不需要把 MinGW 加进 PATH。
- Linux：同一脚本产出 `build/train-env/libdanmaku_env.so` 与 `build/train-env/danmaku_eval`，等价于
  ```bash
  SRC=$(sed 's#^#packages/core/#' packages/core/sources.txt)
  gcc -std=c11 -O2 -ffp-contract=off -fopenmp -fPIC -DDEMO_CORE_BUILD=1 -Ipackages/core/core -Ipackages/core/ai \
      -Itools/train/env -shared -o build/train-env/libdanmaku_env.so tools/train/env/danmaku_env.c $SRC -lm
  gcc -std=c11 -O2 -ffp-contract=off -fopenmp -DDEMO_CORE_BUILD=1 -Ipackages/core/core -Ipackages/core/ai \
      -Itools/train/env -o build/train-env/danmaku_eval tools/train/env/danmaku_eval.c tools/train/env/danmaku_env.c $SRC -lm
  ```
  （Linux 构建本轮**未实际运行**。）
- 产物只写 `build/train-env/`（不碰 `build/native`）。Python 侧默认从这里加载，也可用环境变量 `DANMAKU_ENV_LIB` 指定动态库路径。

## 2. 环境语义

### 2.1 角色

| `role` | 外部控制 | C 内部控制 | A | 动作头 |
|---|---|---|---|---|
| `student` | 全部存活学生（每 tick 经 `DemoStudentOverride` 注入） | Boss：脚本 `boss_ai_choose(kind 0)`（开对手混合时按本局预设走 `boss_ai_choose_ex`，见 §4.3）；或对手模型句柄（与 `boss_ai` 的 kind 1 同一套推理：Boss 特征 → 前向 → 出招头先掩码再 argmax → `ai_boss_action_decode`） | 8 | (9,) |
| `boss` | Boss（`ai_boss_action_decode(move, skill, aim)`） | 学生：核心脚本；或“学生模型句柄 + mix”：每个决策步每名存活学生以 `mix/1000` 概率用 NN（抽签用环境自己的 SplitMix64 流），抽中者经 override 注入，其余仍走核心脚本 | 1 | (9, 5, 16) |

对手模型通过 `nn_policy` 新增的**句柄接口**（`AiModel` + `ai_model_parse` / `ai_model_forward_with`）推理，每个环境可以指向不同模型，不写进程级全局槽（契约 §8）。`set_opponent(model_bytes, env_mask)` 立即生效（下一决策起）；同一模型字节去重共用；模型表上限 64 个。

### 2.2 帧跳步与输入

- 一次 `step` 推进 `frame_skip`（默认 6）个 tick，期间重复同一动作。
- **移动**每 tick 重复；**Boss 的出招请求只在第 1 个 tick 发出**（与 `boss_ai` 的决策节奏、网页“松手发射”一致；若 6 tick 都请求，第 2 tick 起会被记成 `rejected_busy`）。
- 所有 Boss 输入（外部、脚本、模型）都先经 `dmk_sanitize_boss_input`：与桥接 `demo_ext_step_ai` 相同的规范化（攻击只取低 4 位，瞄准向量用 double `hypot` 归一化，无攻击不瞄准）。因此训练环境里的 NN Boss 与网页部署路径逐位一致（见测试 `test_nn_boss_matches_deploy_path`）。
- 强化（`perks=True`）：学生角色由 C 内 Boss 选（脚本偏好）；Boss 角色按 `perk_pick` 选：`"boss_ai"`（默认，脚本偏好）或 `"first"`（立即选第 1 项）。有公开强化时每 tick 都提交选择，不会因等待而阻塞出生。
- 特征在 `world_step_ex` **之后**取（契约 §8 第 1 次修订）。

### 2.3 学生角色的存活槽

- 某时刻没有任何学生可行动（波间 120 tick 出生预告、强化待选、全部阵亡）时，环境在内部继续推进，直到有学生可行动或局终；这些中间时刻不返回训练器，所以每个返回的决策点至少有一个存活槽（满足 `check_vecenv`）。
- **智能体槽 ↔ 世界学生下标**有映射：一名学生整条命都在同一个智能体槽；新出生的学生只放进“此刻空闲、且在上一个返回的决策点**未被报告**”的槽。于是死去学生的槽在下一决策点一定为空，训练器的 GAE 不会把死去学生的最后一步自举到新学生的价值上。
- 放不下的新学生本决策点不报告，在这 `frame_skip` 个 tick 里站住不动，下一决策点再分配（统计 `held_spawns`）。实测随机学生对脚本 Boss、32 环境 × 3000 步共 224 局中出现 23 次（每次只影响一名新学生 0.1 秒）。若一个都报告不了而又有存活学生（8 个槽在上一决策点全部被报告且全部刚死、新波次同时出生），退回为复用这些槽（统计 `slot_reuse_fallbacks`，同一实测中 0 次）。这是**训练环境**对对手节奏的微小改变，不改变核心规则。
- **块内新出生的学生同样站住**：波次出生发生在预告结束的那个 tick，未必落在 6 tick 决策网格上。一个决策块内新出生的学生（包括环境内部快进波间预告时出生的）在本块剩余 tick 里以全 0 动作站住，直到第一次被报告给训练器；外部动作只作用于本块开始时就存活、且学生 ID 不变的学生。核心的学生开火是自动的（`students_fire` 不看 `request_fire`），站住期间照常按冷却开火，命中 Boss 时不计入任何槽的奖励。验证阶段（2026-12-09）发现修复前这些 tick 由核心脚本或该下标上一名学生的旧动作驱动：临时探针 16 环境 × 3000 步中 2176 名新学生有 1503 名在第一次被报告前已被移动，修复后 0 名；回归测试 `test_agent_slot_lifetime_and_spawn_control`。
- 诊断导出（测试用，只读）：`dmk_agent_student(env, i, a, &widx, &id)` 给出当前决策点智能体槽到世界学生下标与 ID 的映射；`dmk_student_debug(env, i, widx, xy4, &id)` 给出该学生的位置与上一 tick 位置。

### 2.4 局终与 infos

- `terminated` = Boss 死亡；`truncated` = 达到 `max_ticks`（默认 7200 tick，即 2 分钟）。局终后自动重置（`auto_reset=False` 时冻结，评估/测试用）。
- `infos` 永远有 `truncated`（bool [N]）；有局终时另有 `final_obs`（[N,A,D]）、`final_alive`（[N,A]：学生角色为局终时刻仍报告的槽，Boss 角色为“截断时 Boss 仍活着”）与 `metrics`（每个键 float32 [N]，只有 done 行有意义）。
- `metrics` 键（`metric_names`）：`kills`（累计击倒）、`ticks`（局长）、`boss_dead`、`truncated`、`boss_hits`（Boss 受击）、`student_hits`、`gpa`（`floor(430n/(n+20))/100`）、`deployed`、`perk_picks`、`use_ring/course/mine/shower`（各招被接受次数）、`energy_ring/…`（各招能量占比）、`kills_per_100_energy`、`reject_rate`（全部出招请求中被拒绝的比例）。
- 不提供 `episode_return`/`episode_length`，由训练器自己统计（`ppo.py` 默认“sum(奖励)/开局存活数”）。

### 2.5 确定性

每个环境有独立的 `World`、`BossAiState` 与 SplitMix64 流；第 i 个环境第 k 局的对局种子 = `mix3(reset 种子, i, k)`，参数随机化与学生混合抽签用另一条由同样三元组派生的流。没有任何共享可写状态，所以同一 `reset(seed)` + 同一动作序列两次运行，观测/奖励/局终逐位相同；OpenMP 线程数 1、8、默认（24）结果逐位相同（测试 `test_determinism_and_thread_independence`）。`dmk_reset_one(i, world_seed)` 可直接指定某个环境的对局种子（评估/对照用）。

## 3. 参数随机化

每次开局（reset 或自动重置）构造配置的顺序严格按契约 §3.2：

1. `demo_config_init` → 学生数、强化开关、`max_ticks`；
2. 固定覆盖 `params`（960×720 参考值，任一被拒绝则创建失败）；
3. 随机化：对键集中的每个键，以当前值 `b` 为中心、强度 `s`（`randomize`，0..1）取区间 `[b + s(tune_min − b), b + s(tune_max − b)]` 均匀采样，`demo_param_set` 写入（组合不合法被拒绝时保留原值；每个键无论成败都抽一次随机数，保持流对齐）；`s = 0` 即默认配置，`s = 1` 即整个调参区间；
4. 最后 `demo_config_set_field_size` 缩放到场地（默认固定 960×720；缩放失败退回未随机化的配置）。

默认键集（40 个）：四招全部键（`ring.* course.* mine.* shower.*`，参数表 0..35）+ `boss.speed`、`student.speed`、`student.bullet_speed`、`energy.regen_per_sec`。可用 `rand_keys=[键名…]` 指定。随机化后的数值经配置条件块（观测里学生 124–139 维、Boss 216–231 维）自动反映给策略。

## 4. 奖励

奖励在 C 内由每 tick 的事件与计数合成，权重由 `DmkRewardWeights` 结构体传入（Python：`reward={字段: 值}`）。学生槽只在“该步开始时被报告存活”时领取奖励（协议要求步前死亡槽奖励为 0）。

| 字段 | 默认 | 含义 |
|---|---|---|
| `s_alive_tick` | 0.002 | 学生每存活 1 tick |
| `s_hit_boss` | 2.0（任务 E2 前为 1.0） | 自己的弹命中 Boss（有效受击，事件 `HIT` 的 source 为该学生） |
| `s_hit_taken` | −0.5 | 被 Boss 弹命中（有效受击） |
| `s_knockdown` | −1.0 | 被击倒 |
| `s_boss_death` | 3.0 | Boss 死亡时，该步开始时存活的每个槽 |
| `s_approach` | 0.25（Boss 角色 0） | 接近塑形权重 w（见下）。**不在 `DmkRewardWeights` 结构体里**，经 `dmk_set_shaping` 传入；Python 仍写在 `reward` 里 |
| `b_kill` | 1.0 | Boss 每击倒 1 名学生 |
| `b_hit_student` | 0.2 | Boss 弹每命中学生 1 次 |
| `b_hit_taken` | −0.5 | Boss 每受击 1 次 |
| `b_death` | −3.0 | Boss 死亡 |
| `b_energy_waste` | −0.002 | 每个“能量已满且没有招式在进行”的 tick（统计 `energy_full_idle_ticks` 的增量） |
| `b_use[4]` | 0, 0, 0, 0 | 桃李苑/课表/金矿/淋浴每被接受 1 次（“人格”：给偏爱的招正值；也可写 `b_use_ring` 等单项） |
| `b_reject` | −0.01 | 每次出招请求被拒绝（任何原因） |
| `b_alive_tick` | 0 | Boss 每存活 1 tick |

默认权重是起点，不是调好的结论。

### 4.1 接近塑形（任务 E2）

学生角色每个决策步、对步前报告存活的每个槽加 `γΦ(s') − Φ(s)`，势能 `Φ = −w × 学生到 Boss 的距离 / 场地对角线`（960×720 时对角线 1200 px）。学生在本步内倒下、或 Boss 死亡（终止）时 `Φ(s') = 0`；时限截断时用实际 `Φ(s')`（训练器对截断做价值自举）。`Φ(s')` 按训练器视角取该槽在 `s'` 的报告占用者：`ppo.compute_gae` 只在“局未结束且该槽在 `s'` 仍报告存活”时延续，所以槽在 `s'` 不报告就取 0；极少见的槽复用回退（`slot_reuse_fallbacks`）在同一步把槽换成新学生、训练器视为延续时，取新学生的势能（任务 E2 验证时修正：原实现此处取 0，训练器视角的这条轨迹的塑形折扣和会多出 `−Φ(新学生出生位置) = +w·d/对角线`，不再恒为 `−Φ(s₀)`）。这是 Ng 等（1999）的势能型塑形：对任一条命，塑形项的折扣和恒为 `−Φ(s₀)`（与策略无关），所以不改变最优策略，只给“靠近 Boss”一个即时的梯度信号。`γ` 用 `shaping_gamma`（默认 0.99），**必须等于训练器的 gamma**，否则不再是势能型。

`w = 0.25` 的量级：学生 150 px/s，一个决策步（0.1 s）最多改变距离 15 px，`w·Δd/1200 ≤ 0.0031`；常数项 `w(1−γ)d/1200 ≤ 0.0025`；对比存活奖励每步 `0.002 × 6 = 0.012`，塑形每步不超过存活奖励的约 1/4，整条命的塑形总量被 `w = 0.25` 封顶（小于一次被击中的 0.5）。

### 4.2 `s_hit_boss` 默认值 1.0 → 2.0 的理由（任务 E2）

训练用 `γ = 0.99`（每决策步 0.1 s，有效视野约 100 步 = 10 s）。在这个视野内“继续活着”的折扣价值约 `0.012 × 100 = 1.2`；为了打中 Boss 而靠近，若因此多挨一发，代价约为 `0.5`（受击）+ `1/3 × 1.0`（3 发击倒）+ `1/3 × 1.2`（失去的存活价值）≈ 1.2。命中奖励 1.0 时，只有“每多挨一发能多打中 ≥ 1.2 发”才划算；2.0 时门槛降到约 0.6 发。从队伍角度，Boss 只有 6 点体力、学生是无尽增援，Boss 受击远比学生受击珍贵，所以让一次命中的价值明显高于一次受击（4 倍于 `s_hit_taken`）。Boss 被打死另有 `s_boss_death` 3.0。这是按量级推理定的起点，不是调参结论；阶段一（权重 1.0、只对原脚本 Boss）学生命中 Boss 次数为 0 的主要原因是原脚本 Boss 几乎打不中（见 §4.3 与 `docs/final-sprint/training-log.md`），提高权重只是辅助。

### 4.3 学生角色的脚本 Boss 对手混合（任务 E2）

`packages/core/ai/boss_ai.h` 新增可调强度 `BossAiTuning` 与 `boss_ai_choose_ex`（默认值与原脚本逐 tick 一致）和 4 个预设：0 `script`（原脚本）、1 `skilled`、2 `casual`、3 `novice`（数值与意图见 `boss_ai.c` 的 `boss_ai_tuning_preset`）。`dmk_set_boss_mix(env, weights, count)`（Python：`boss_mix={预设: 权重}`、4 元列表或 `"default"`；`boss_preset="novice"` 固定一个）开启后，每局开始时用**由对局种子派生的独立随机流**按权重抽一个预设，不动参数随机化与学生混合的随机流（只给 `script` 权重时与关闭逐位相同，测试 `test_boss_mix_presets`）。默认关闭（每局原脚本，与任务 E2 之前相同），这样 `tools/train/scripts/eval_student.py` 等已有工具的“脚本 Boss”含义不变。`DEFAULT_BOSS_MIX` = novice 0.3 / casual 0.3 / skilled 0.2 / script 0.2。

每局指标多了 `boss_preset`（本局预设 id；装了 Boss 对手模型的环境记 −1）。`dmk_env_boss_preset(env, i)` 查询当前对局的预设。

预设强度的 AI 对局参考（核心脚本学生 3 人首波、默认配置、强化开、2 分钟截断、世界种子 2000001–2000064，`danmaku_eval`）：

| 预设 | Boss 每局受击 | Boss 死亡局数 | Boss 每分钟击倒 |
|---|---|---|---|
| script | 0.031 | 0/64 | 21.20 |
| skilled | 2.156 | 1/64 | 21.10 |
| casual | 4.484 | 17/64 | 18.87 |
| novice | 6.250 | 56/64 | 13.14 |

### 4.4 与较早动态库的兼容

`DmkEnvConfig` 与 `DmkRewardWeights` 的布局、`DMK_ABI_VERSION`（1）都没变；任务 E2 的接口全部是新增函数。`danmaku_vec.py` 加载较早的动态库（例如 `tools/train/runs/student-s1/bin/` 里的副本）时 `lib.has_e2 = False`，不给 `boss_mix`/`boss_preset`/`s_approach`/`shaping_gamma` 就照常工作（奖励默认值以所加载的动态库为准：旧库 `s_hit_boss` 1.0、无塑形）；给了则明确报错。注意：新库的默认奖励变了（`s_hit_boss` 2.0、`s_approach` 0.25），用新库重跑旧配置文件（如 `student-s1.json`）得到的不是阶段一当时的奖励；要复现阶段一请显式写 `reward: {"s_hit_boss": 1.0, "s_approach": 0}`，或用运行目录 `bin/` 里的副本。

## 5. Python 用法（`tools/train/danmaku_vec.py`）

```python
from tools.train.danmaku_vec import make_env
env = make_env("boss", num_envs=256, seed=1, randomize=1.0, perks=True,
               reward={"b_use": [0, 0, 0.3, 0]})          # 偏爱金矿的“人格”
env.set_opponent(open("student.udnn", "rb").read())       # 学生对手模型（全部环境）
env.set_opponent(None, env_mask=mask)                     # 部分环境回到脚本
```

```bash
.venv/Scripts/python.exe -m tools.train.ppo --env danmaku --role student --num-envs 256 --horizon 128 \
    --env-arg randomize=1.0 --env-arg perks=true --env-arg max_ticks=7200 --seed 1
```

关键字参数：`threads`（0 = OpenMP 默认）、`frame_skip`、`max_ticks`、`field`、`students`、`perks`、`perk_pick`、`student_mix`、`randomize`（True = 1.0）、`rand_keys`、`params`、`reward`、`opponent`（对手模型文件）、`auto_reset`。另有 `param_table()`、`param_index(key)` 查询参数表。适配器用 `dmk_config_size()` 核对 ctypes 结构体布局。

## 6. 评估器 `danmaku_eval`

```bash
build/train-env/danmaku_eval.exe input.json -o output.json     # 输入可用 - 表示 stdin；不给 -o 则写 stdout
```

对局走与网页相同的路径：配置按 §3.2（默认 → 学生数/强化/学生策略 → `params` → 档位 mix 写入 `student.nn_mix_permille` → 缩放）；Boss 每 tick `boss_ai_choose(kind)` 并经桥接同款规范化后 `world_step_ex`；学生 NN 用**核心自身的挂接点**（全局学生槽 + `bot_rng` 抽签，即网页 `flags` bit2 的路径），Boss NN 用全局 Boss 槽（kind 1）。全局槽在每个档位开始前装入一次，档位内的对局只读、OpenMP 并行（与训练环境的逐环境句柄是两条不同的代码路径：评估器求“与部署一致”，训练环境求“逐环境不同对手”）。`boss_ai_init` 的种子与桥接 `demo_reset_sized` 相同（= 对局种子）。

### 输入

```json
{
  "params": {"ring.cost": 30, "boss.hp": 8},
  "patch_version": 7,
  "boss": {"kind": "model", "model": "path/boss.udnn"},
  "student_tiers": [
    {"name": "t0", "model": null},
    {"name": "t2", "model": "path/student.udnn", "mix": 700}
  ],
  "seeds": [1, 2, 3, 4],
  "max_ticks": 36000,
  "perks": true,
  "students": 3,
  "field": [960, 720],
  "threads": 0
}
```

| 键 | 默认 | 说明 |
|---|---|---|
| `params` | 无 | 参数覆盖：`{键: 值}` 或 `[[键或下标, 值], …]`（960×720 参考值）；未知键或被拒绝即报错退出 |
| `patch_version` | 6 | ≥7 时写入 `DemoConfig.version`（影响配置哈希） |
| `boss` | 脚本 | `{"kind": "script"}` 或 `{"kind": "model", "model": 文件}`；可另加 `"preset": "script/skilled/casual/novice"`（或 0..3）与 `"tuning": {dodge_prob, reaction_decisions, aim_noise_deg, move_noise, attack_rate}`（在预设之上逐项覆盖），只作用于脚本决策；非默认时走 `boss_ai_choose_ex`，`setup` 里回报 `boss_preset`（名称 / `custom`）与 `boss_tuning`（任务 E2） |
| `student_tiers`（或 `tiers`） | 一个脚本档 | 每项 `{name, model: 文件或 null, mix: 0..1000（默认 1000）}`；`model` 为 null = 脚本学生 |
| `seeds` | 必填 | 非负整数列表；每个档位都跑全部种子（同种子跨档位可比） |
| `max_ticks` | 36000 | 单局截断（10 分钟） |
| `perks` | true | 强化开关 |
| `students` | 3 | 首波学生数 1..8 |
| `field` | [960, 720] | 场地 |
| `threads` | 0 | OpenMP 线程（0 = 默认） |

相对路径相对于当前工作目录。输入错误时向 stderr 打印原因并以退出码 2 结束。

### 输出

```json
{
  "version": 1,
  "data_source": "AI virtual players (script/model vs script/model), not human data",
  "setup": {"max_ticks": …, "perks": …, "students": …, "field": […], "seeds": 4, "threads": 24,
            "boss_kind": "model", "boss_model_hash": …, "boss_model": "…", "feature_version": 1},
  "overall": { 指标块（全部档位合并） },
  "tiers": [
    {"name": "t0", "student_policy": "script", "student_model_hash": 0, "mix_permille": 0,
     "config_hash": …, "student_model": "", "metrics": { 指标块 },
     "games": [{"seed": 1, "ticks": …, "kills": …, "boss_dead": …, "truncated": …, "gpa": …,
                "boss_hits_taken": …, "perk_picks": …, "deployed": …, "accepted": [环, 课, 矿, 淋],
                "energy": [环, 课, 矿, 淋],
                "rejected": {"no_energy": [4], "busy": [4], "geometry": [4], "no_target": [4]},
                "uses": [4], "saturated": [4], "first_saturated_tick": [4], "final_cost_now": [4],
                "final_cost_base": [4], "energy_max_end": …}, …]}
  ]
}
```

逐局 `energy`（四招能量消耗）与 `rejected`（四招按原因的拒绝次数）为 2026-12-10 经济系统 v2 P0 追加的只读输出字段（来自同一 `DemoRunStats`，不改对局逻辑）；逐局求和等于该档位 `metrics.patterns` 的合计。使用方：`tools/balance/longrun.py`。

逐局经济诊断字段（2026-12-10 经济系统 v2 P2 追加，只读，`economy-v2-spec.md` §10）：`uses` = 局末 `world->ext.pattern_uses`（未丢事件时等于 `accepted`）；`saturated` = 被接受时已顶格的出招次数（该招 α>0 且 `c0 + ⌊c0·α·u/1000⌋ ≥ max(c0, 封顶)`，`u` 为本次之前的次数，`c0`/封顶取该 tick 结束后的值——强化在同 tick 出招前生效）；`first_saturated_tick` = 首次顶格出招那一 tick 结束后的 tick（−1 = 未顶格）；`final_cost_now`/`final_cost_base`/`energy_max_end` = 局末有效费用、强化后基础费、当前上限。对局循环每 tick 只读核心访问器，不改对局；旧字段与追加前逐字节相同（α=0 与 α=60‰ 各 2 格 × 16 种子 × 21600 tick 已对照）。使用方：`tools/balance/econ_search.py`。

指标块：

| 键 | 含义 |
|---|---|
| `games` / `boss_dead` / `truncated` | 局数、Boss 死亡局数、触顶截断局数 |
| `boss_survival_ticks` | Boss 存活 tick 分布：`mean/median/p10/p25/p75/p90/min/max`（截断局按 `max_ticks` 计，是删失数据） |
| `kills`、`kills_total` | 每局击倒数分布与合计 |
| `gpa_mean`、`gpa_of_mean_kills` | 各局 GPA（`floor(430n/(n+20))/100`）的均值；以及平均击倒数代入公式的 GPA |
| `boss_hits_taken_mean` | Boss 平均受击 |
| `energy_spent_total`、`kills_per_energy` | 总能量消耗；全部击倒 / 全部能量 |
| `energy_full_idle_ratio` | 能量满且空闲的 tick 占比 |
| `patterns.<ring|course|mine|shower>` | `accepted`、`use_share`（占全部接受次数）、`energy_spent`、`energy_share`、`kills`（该招造成的击倒）、`hits`、`bullets`、`kills_per_energy`、`attempts`（接受 + 各类拒绝）、`rejected.{no_energy,busy,geometry,no_target}` 与对应的 `reject_rate`（÷ `attempts`，另有 `total`） |

`config_hash` 是按上述顺序构造后、缩放后的 `demo_config_hash`（与网页/服务器同一函数；不含 `max_ticks`）。

## 7. C 接口摘要（`danmaku_env.h`）

`dmk_default_config` → 改字段 → `dmk_create`（失败返回 NULL 与原因）→ `dmk_reset(seed)` → 循环 `dmk_step(actions)`；输出缓冲由环境持有（`dmk_obs/alive/action_mask/rewards/dones/truncated/final_obs/final_alive/metrics`），下一次调用覆盖。另有 `dmk_set_opponent`、`dmk_set_env_mix`（逐环境 mix）、`dmk_reset_one`、`dmk_episode_stats`（最近一局的完整 `DemoRunStats` 快照与 `held_spawns` 等计数）、`dmk_world`（只读世界，测试用）、参数表查询与 `dmk_sanitize_boss_input`。任务 E2 新增：`dmk_set_boss_mix/dmk_get_boss_mix/dmk_env_boss_preset/dmk_boss_preset_count/dmk_boss_preset_name/dmk_boss_preset_tuning`（对手混合）、`dmk_set_shaping/dmk_get_shaping`（接近塑形）、`dmk_boss_debug`（Boss 位置，测试用）；`DmkEpisodeStats` 末尾追加 `boss_preset`，指标多一个 `boss_preset`。

## 8. 验证（本轮实际运行）

- `bash tools/train/env/build.sh`：23 个核心源文件 + 环境/评估器，无警告。
- `.venv/Scripts/python.exe -m unittest tools.train.tests.test_danmaku_env`：11 项全过——`check_vecenv`（两角色 × 默认/随机化+强化，另含 NN 对手）、确定性与线程数无关、逐环境对手互不影响、自动重置与截断、掩码、奖励符号、override 生效、随机化反映到条件块、存活槽不跨命与新学生出生后不被非策略控制移动、评估器 4 种子 JSON、**训练环境 NN Boss 与评估器部署路径逐局一致**。
- 吞吐、PPO 端到端与黄金守门数字见任务交付报告。

- 任务 E2（2026-12-09）：`npm.cmd run build:native`（CTest 23/23，`test_ai_boss` 新增“默认 tuning / NULL / script 预设与旧 `boss_ai_choose` 在 3 种子 × 2 kind × 6000 tick 上逐 tick 输出与 `BossAiState` 逐字节一致”与预设语义用例）；`bash .sprint-logs/check-golden.sh` 46 项 PASS；`bash tools/train/env/build.sh` 无警告；`.venv/Scripts/python.exe -m unittest discover tools/train/tests` 51 项全过，其中新增 `test_boss_mix_presets`（默认关闭、固定预设、抽签确定且分布符合权重、只给 script 权重与关闭逐位相同、NN 对手记 −1、非法参数）、`test_approach_shaping`（其余奖励为 0 时每步奖励与按位置独立重算的 `γΦ' − Φ` 一致，含本步倒下与 Boss 死亡的终止态）、`test_evaluator_boss_preset`、`test_export_relative_tolerance`。
- `eval_presets.py`：对指定学生模型按 Boss 预设分别做留出评估（训练环境路径 + `--c-eval` 部署路径），复用 `tools/train/scripts/eval_student.py`。

## 9. 未覆盖 / 已知局限

- Linux `.so` 只给出命令，本轮未在 Linux 上构建或运行。
- Boss 角色里的“学生模型 + mix”在训练环境中按 6 tick 决策、用环境自己的随机流抽签、在步进**之间**取特征；网页/评估器的学生 NN 走核心挂接点（每 `student_decision_ticks` 决策、`bot_rng` 抽签、步进**内部**取特征）。两者是同一模型的两种调用方式，轨迹不逐位相同（契约 §8 已接受特征时刻差异）。
- 增援（`reinforce_add`）在训练环境与评估器中恒为 0，没有覆盖对决模式。
- 默认奖励权重未经调优（阶段一正式训练用的是任务 E2 之前的默认值，见 `docs/final-sprint/training-log.md`）。
- Boss 强度预设按“脚本学生能打中多少”粗调，没有真人 Boss 数据可对照；“拟人化”只是意图，不是验证过的结论。
