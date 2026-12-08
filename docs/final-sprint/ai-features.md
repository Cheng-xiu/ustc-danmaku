# AI 模块说明：特征、动作、模型槽与脚本 Boss（任务 A2）

状态说明（沿用 `AGENTS.md`）：本文描述的内容均已在 `packages/core/ai/` 中**实现**，并由 `tests/test_ai_*.c` 与黄金轨迹对照**验证**（实际命令与数字见任务交付报告与本文第 7 节）。尚未做、未验证的部分在第 8 节列出。接口依据：`docs/final-sprint/CONTRACT.md` §3.7。

文件一览：

| 文件 | 内容 |
|---|---|
| `packages/core/ai/ai_features.h/.c` | 学生与 Boss 特征（`AI_FEATURE_VERSION 1`）、配置条件块、动作解码、技能掩码 |
| `packages/core/ai/nn_policy.h/.c` | 两个全局只读模型槽、UDNN1 严格加载、无 libm 前向、`ai_argmax` |
| `packages/core/ai/boss_ai.h/.c` | 脚本 Boss（手动瞄准版）与 NN Boss 的统一入口 `boss_ai_choose` |
| `packages/core/core/world.c` 的 `student_decide` | `A2_STUDENT_NN_HOOK`：学生 NN 与脚本的混合决策（A1 留的唯一挂接点） |
| `tests/test_ai_features.c / test_ai_nn.c / test_ai_boss.c / test_ai_boss_eval.c` | 原生测试；数据在 `tests/data/ai/`（`gen_test_data.py` 用 `tools/train/udnn.py` 生成） |

## 1. 总约束

- **只用公开信息**：屏幕上看得见的位置、速度、血量、能量、预警（计划原点与方向）与弹。不读 `world_rng/bot_rng/explore_rng/perk_rng`、`plan.geometry_seed`、`StudentBotState` 的内部状态（`test_ai_features` 打乱这些字段后特征逐位不变）。
- **纯函数**：特征提取只读 `World`，不写任何全局状态，可被批量环境多线程并行调用（`test_ai_features` 核对调用前后 `World` 字节不变）。
- **浮点**：特征只用 `+ - * /`、`sqrtf`、`fabsf`；动作的 16 个瞄准方向与 8 个移动方向是常量表，没有三角函数，原生与 Wasm 一致。`demo_core` 编译带 `-ffp-contract=off`。
- **值域**：每个输出统一夹紧到 `[-1,1]`，NaN 视为 0（`test_ai_features` 在 4 局完整对局中逐 5 tick 检查全部维度）。比例类量落在 `[0,1]`，位置类落在 `[-1,1]`。

“逼近时间 / 脱靶距离”的定义（学生与 Boss 的威胁弹共用）：对观察者静止、弹匀速直线运动，`tca = -(r·v)/|v|²`（秒，r 为弹相对观察者的位置、v 为弹速度 px/s），`miss = |r + v·tca|`。只保留 `r·v < 0`（正在逼近）、`tca <= 2 s`、`miss <= 160 px` 的弹，按 `tca` 升序（同值取弹池下标小者）保留前 N 发；空位整段补 0。

## 2. 学生特征（`ai_student_obs_dim() == 140`）

`ai_student_features(world, index, out)`：index 越界或该学生已倒下时整段写 0。字段下标是 `out[]` 的下标。

| 下标 | 含义 | 归一化 |
|---|---|---|
| 0, 1 | 自身 x, y | `2·x/field_w − 1`，`2·y/field_h − 1` |
| 2 | 血量比例 | `hp/hp_max`（0..1） |
| 3 | 受击无敌剩余 | `invuln_ticks / student_hurt_invuln_ticks`（0..1） |
| 4 | 开火冷却 | `fire_cooldown / student_fire_interval_ticks`（0..1） |
| 5 | 本 tick 能否开火 | 0/1（`student_fire_ready`） |
| 6–9 | 到左/右/上/下墙的距离 | `min(d,240)/240`（0..1） |
| 10, 11 | Boss 相对位置 | `dx/field_w`，`dy/field_h` |
| 12 | 到 Boss 的距离 | `dist / 场地对角线` |
| 13, 14 | 指向 Boss 的单位向量 | 距离 < 1e-3 时为 0 |
| 15 | Boss 血量比例 | `hp/hp_max` |
| 16, 17 | Boss 速度（最近一次移动） | `(x − boss_prev_x)·60 / boss_speed`（y 同理），夹紧到 [-1,1]（prev 的语义见下） |
| 18 | Boss 受击无敌剩余 | `invuln / boss_hurt_invuln_ticks` |
| 19–21 | 攻击状态 one-hot：空闲 / 预警 / 攻击中 | 0/1 |
| 22–25 | 当前招式 one-hot：桃李苑 / 课表 / 金矿 / 淋浴 | 空闲时全 0 |
| 26 | 阶段进度 | 预警：`已过 tick/预警时长`；攻击中：`(已过−预警)/攻击时长`；空闲 0 |
| 27, 28 | 计划原点相对自身 | `(origin−self)/field`（空闲为 0） |
| 29, 30 | 计划方向（单位向量） | 空闲为 0 |
| 31–114 | 12 发最具威胁的 Boss 弹，每发 7 维 | 见下 |
| 115–120 | 最近 2 名存活同伴，每名 3 维 | 存在位，`dx/field_w`，`dy/field_h` |
| 121 | 存活学生占比 | `alive/8` |
| 122 | 是否处于出生预告 | 0/1 |
| 123 | Boss 能量比例 | `energy/energy_max` |
| 124–139 | 16 维配置条件块 | 第 4 节 |

每发威胁弹 7 维：`存在位`、`rx/field_w`、`ry/field_h`（弹相对自身）、`vx/600`、`vy/600`（弹速度，px/s）、`tca/2`、`miss/160`。

## 3. Boss 特征（`ai_boss_obs_dim() == 232`）

| 下标 | 含义 | 归一化 |
|---|---|---|
| 0, 1 | 自身 x, y | `2·x/field_w − 1`，`2·y/field_h − 1` |
| 2 | 血量比例 | `hp/hp_max` |
| 3 | 受击无敌剩余 | `invuln / boss_hurt_invuln_ticks` |
| 4 | 能量比例 | `energy/energy_max` |
| 5–8 | 到左/右/上/下墙的距离 | `min(d,240)/240` |
| 9–11 | 攻击状态 one-hot：空闲 / 预警 / 攻击中 | 0/1 |
| 12–15 | 当前招式 one-hot | 空闲时全 0 |
| 16 | 阶段进度 | 同学生特征第 26 维 |
| 17–20 | 四招当前可出位 | `world_pattern_available`（能量、空闲、有存活目标） |
| 21 | 是否处于出生预告 | 0/1 |
| 22 | 距下一波出生 | `(wave_spawn_tick−tick)/wave_gap_ticks`（预告期内，否则 0） |
| 23 | 已清波数 | `waves_cleared/20`（夹紧） |
| 24 | 存活学生占比 | `alive/8` |
| 25 | 累计击倒 | `students_defeated/50`（夹紧） |
| 26 | 是否有未选的公开强化 | 0/1 |
| 27 | 弹池占用 | `live/800` |
| 28–91 | 8 个学生槽（按到 Boss 距离升序，同距取下标小者），每槽 8 维 | 存在位，`dx/field_w`，`dy/field_h`，`dist/对角线`，血量比例，`vx`，`vy`（最近一次位移·60/`student_speed`；出生帧为 0，见下），开火冷却比例 |
| 92–203 | 16 发最具威胁的学生弹，每发 7 维 | 同第 2 节（观察者为 Boss） |
| 204–215 | 12 个强化等级 | `level/3` |
| 216–231 | 16 维配置条件块 | 第 4 节 |

**速度分量与出生帧（验证阶段发现的缺陷，F1 已在核心修复根因）**：速度一律由 `(当前位置 − prev)·60 / speed` 得出。F1 之前核心只在每个 tick 开头刷新 `student_prev_x/y`，而波次出生与增援出生发生在 tick 末尾，出生后第一次取特征会读到该下标上一名学生的旧位置（实测默认配置下每次出生帧约 150–680 px 的假位移，被夹紧成 ±1），当时特征层用“位移超过 `2·speed/60` 记 0”临时兜底。F1（2026-12-09）在 `world_initialize_student`（波次、增援与开局出生都经过它）里把该下标的 `student_prev_x/y` 同步为出生位置；碰撞只在本 tick 的 `remember_positions` 之后读 prev，因此规则结果不变（`.sprint-logs/check-golden.sh` 46 项逐字节全过）。特征层的兜底分支随之删除，直接用 prev：出生帧速度恰为 0。等价性由 `tests/test_ai_features.c: test_velocity_is_legal_on_spawn_frames` 保证：4 局（默认、增援、强化各覆盖）从 reset 后起每个 tick 断言 Boss 与每名存活学生相对 prev 的位移不超过一步 `speed/60`（被删分支要 > 2 步才触发，故从不触发），新出生学生的 prev 恰为出生位置，且速度特征模长 ≤ 1；本轮实测 14 个波次出生帧、23 个增援出生帧、59,680 次位移检查、113 次新生检查，0 失败。其他读取 `student_prev_*` 的代码（如训练环境自己的特征）不再需要另做出生帧处理。

## 4. 配置条件块（16 维，学生与 Boss 共用）

每维取参数表当前值，按该参数的 `tune_min..tune_max` 线性映射到 `[-1,1]`，区间外夹紧。顺序（下标取自参数表，**只追加不重排**；`test_ai_features` 逐项核对键名）：

`ring.bullet_speed`(3) `course.bullet_speed`(11) `mine.bullet_speed`(21) `shower.bullet_speed`(30) `ring.cost`(0) `course.cost`(8) `mine.cost`(18) `shower.cost`(27) `boss.speed`(37) `boss.hp`(36) `student.speed`(40) `student.hp`(39) `student.fire_interval_ticks`(41) `student.bullet_speed`(42) `energy.regen_per_sec`(45) `energy.max`(43)

读取的是 `world->cfg` 的**当前**值（含强化已经改过的值），因此训练时随机化的配置与运行时的补丁、强化走同一条通道。强化把 `energy.max` 推过调参上界时该维会饱和在 +1。强化“调课”（F1 起为课表费用 ×(1−m)）把 `course.cost` 从默认 50 依次降到 40、32、26，低于其调参下界 35 时该维饱和在 −1。

## 5. 动作编码

- **学生**（9）：`0..7` 八方向，顺序与 `student_bot.c` 的 `BOT_DIRS` 完全相同（0°、45°…315°，屏幕坐标 y 向下）；`8` 与越界 = 停。`request_fire` 恒为 `true`（核心按冷却裁决，脚本的该字段也不被核心使用）。
- **Boss**：`move`（9，同上）× `skill`（5：0 不出招，1..4 = 桃李苑/课表/金矿/淋浴）× `aim`（16：第 k 项方向角 = k × 22.5°，0 = +x，k 增大朝 +y 即屏幕下方）。`ai_boss_action_decode` 先 `boss_input_clear`；`skill ∈ 1..4` 且 `aim ∈ 0..15` 时才设置 `attack_requested[skill−1]`、`manual_aim = true` 与 `aim_dir`（与网页“松手发射”写入的 `BossInput` 字段一致：一个 tick 的请求，由核心原子检查几何/能量/CD）。
- **技能掩码** `ai_boss_skill_mask`：`mask[0]` 恒为 1；`mask[1..4]` 等于 `world_pattern_available`。几何不可行（例如学生贴在 Boss 120 px 内时的金矿）要等出招时由核心裁决，拒绝不扣能量。

## 6. 模型槽与 UDNN1

接口见 `nn_policy.h`。要点：

- 两个全局只读槽：`AI_MODEL_SLOT_STUDENT`(0)、`AI_MODEL_SLOT_BOSS`(1)，静态存储每槽 1 MiB（无动态内存）。`ai_model_hash` 是**模型字节**的 FNV-1a 32 位，空槽为 0。
- **加载严格校验**（任一不满足返回 `false` 且槽保持原样，`test_ai_nn` 逐项覆盖）：大小在 `[68, 1 MiB]` 且与按头部推出的长度**精确相等**；magic/version；`role` 与槽位一致；`feature_version == AI_FEATURE_VERSION`；`obs_dim` 等于该角色的 `ai_*_obs_dim()`；`n_hidden/n_heads ∈ 1..3`；未使用的 hidden/head 槽与 reserved 全 0；每个隐藏层宽度 `1..1024`；输出头布局与角色一致（学生 1 头 × 9 维；Boss 3 头 × 9/5/16 维）；全部权重有限（拒绝 NaN/Inf）。
- **前向**：`s = b[o]; for i: s += W[o·in+i]·x[i]`（单精度、固定累加顺序），隐藏层 `ReLU`，不调用 libm。该顺序与 `tools/train/udnn.py` 的 `order="seq"` 一致，因此 `tests/test_ai_nn.c` 对 4 个随机模型 × 24 条向量的最大误差实测为 **0**（契约要求 < 1e-5）。`obs` 含非有限数或结果非有限时返回 `false`。
- `ai_argmax`：并列取最小下标。Boss 的出招头先按技能掩码屏蔽，再取 argmax。

### 学生 NN 挂接（`world.c: student_decide`）

`cfg.ext.student_policy == NN` **且**学生槽就绪时，每次决策先用 `rng_below(&world->bot_rng, 1000) < student_nn_mix_permille` 抽签决定用 NN 还是脚本；NN 路径失败（维度不符、前向失败）回退脚本。`student_policy == SCRIPT`（默认）不读取 `ai/` 的任何状态、不抽任何 RNG，黄金轨迹逐字节不变。`mix = 0` 的 NN 策略每次决策仍会抽签（`bot_rng` 前进），但学生行为与纯脚本相同。外部动作覆盖（`DemoStudentOverride`）优先于策略。

## 7. 脚本 Boss（`boss_ai_choose`，kind 0）

- **节奏**：每 6 tick 决策一次并保持移动；出招请求只在决策 tick 发出一次，其余 5 tick 只重复移动。有公开强化时每次调用都立即在 `ext_out->perk_choice` 写入选择（`ext_out` 先清零，可为 `NULL`）。
- **移动**：9 个候选（八方向 + 停），在 0.6 s 视野内按 3 tick 步长外推 Boss 与每发学生弹，惩罚擦碰/命中（受击无敌期内的采样点不计）；叠加贴墙惩罚、对最近学生的距离偏好（约 300 px，且保持 ≥ 150 px 以便使用金矿的 120 px 安全距离）、同方向惯性、以及一个来自 `BossAiState.serial`（SplitMix64）的极小随机扰动（只用于打破并列）。
- **出招**：只在空闲且至少有一招买得起时评估。候选方向 = 16 个网格方向 + 指向每名存活学生 + 指向存活学生重心；对每个（招式，方向）调用核心的纯几何工厂 `attack_build_aim_plan`（不可行即淘汰；不论能量够不够都评估），再用 `pattern_aim_emit` 取出各波的弹，按直线外推估计每名学生被命中的波数（含到达时间折扣）得到预期收益 S（单位≈“学生击倒进度”，击倒另加 0.5）。每招取最优方向，净收益 `N = S − 0.025·费用`；全局最优招买得起就出，买不起时只有买得起的次优招 `N ≥ 0.85·最优 N` 才先出，否则等能量。因此四招都会被用到，淋浴/课表在目标密集时被攒出。
- **强化偏好**：`boss_heal > boss_invuln > energy_regen > kill_refund > bullet_speed > energy_max > quick_windup > boss_speed > ring_density > shower_wave > mine_wave > course_tight`，在公开项里选最靠前者。
- **确定性**：除传入的 `World` 外只读写 `BossAiState`；`test_ai_boss` 验证同种子两次运行 `World` 逐字节相同、记录输入重放后逐字节相同、`boss_ai_choose` 不修改 `World`。
- **NN Boss（kind 1）**：Boss 模型槽就绪且维度正确时，用 `ai_boss_features` → `ai_model_forward` → 三个头的 argmax（出招头先屏蔽）→ `ai_boss_action_decode`；否则回退脚本（`test_ai_boss` 验证空槽时 kind 1 与 kind 0 输出逐字节相同）。模型没有强化输出头，强化选择始终用脚本偏好。

### 强度对比（真实运行，`tests/test_ai_boss_eval.c`）

对手：默认配置下的脚本学生；20 个种子（1..20）。`mixed` 是 `sim --script mixed` 的复刻，已核对与真实 `sim.exe` 逐种子相同（20 局平均 366 tick、总击倒 8）。

| Boss | 局数 | 单局上限 | 平均存活 tick | 平均击倒 | 平均受击 | Boss 死亡局数 |
|---|---|---|---|---|---|---|
| sim `--script mixed` | 20 | 36000 | 366.1（6.1 s） | 0.40 | 6（每局都死） | 20/20 |
| 脚本 Boss（强化关） | 20 | 7200 | 7200（120 s，触顶） | 38.6 | 0.00 | 0/20 |
| 脚本 Boss（强化关） | 20 | 36000 | 36000（600 s，触顶） | 232.7 | 0.40 | 0/20 |
| 脚本 Boss（强化开） | 20 | 36000 | 36000（600 s，触顶） | 306.9 | 0.35 | 0/20 |

结论与解读（只对这个对手成立）：脚本 Boss 在 20 个种子上都撑满了 10 分钟，几乎不被击中；这说明**脚本学生不预判、只朝当前位置开火，几乎打不到会躲弹的 Boss**，这是第二环（自动平衡）和训练对手池需要知道的事实——它不代表真人玩家会这么强，也不是 NN 学生的表现。

### 7.1 可调强度与人格旋钮（`boss_ai_choose_ex` / `BossAiTuning`）

任务 E2 附加 `boss_ai_choose_ex` 与 5 个“拟人化”旋钮（`dodge_prob`、`reaction_decisions`、`aim_noise_deg`、`move_noise`、`attack_rate`）
及 4 个强度预设（script / skilled / casual / novice），说明与粗调数据在 `packages/core/ai/boss_ai.h`、`boss_ai.c` 的注释里。
任务 H2（2026-12-09）在结构体末尾再附加 4 个人格旋钮（只作用于脚本决策，默认值下行为逐位不变）：

| 字段 | 区间 / 默认 | 作用 |
|---|---|---|
| `skill_bias[4]` | [0, 8] / 1 | 四招（桃李苑、课表、金矿、淋浴）的选择偏好乘子：该招净收益改为 `bias × S − 0.025·费用`。0 = 永不选；>1 更愿意用，包括“买不起时等能量攒它” |
| `perk_pref` | 0..3 / 0 | 强化偏好表：0 = 上面的原偏好；1 进攻（快弹、深挖、加时、桃李满园、提前点名在前）；2 生存（教学评估优秀、铁饭碗、教授步伐在前）；3 经济（加课、挂科返点、扩招、调课在前）。越界当作 0。强化选择对 kind 0/1 都走偏好表（NN Boss 没有强化头），所以这一项对 NN Boss 的强化选择同样生效 |
| `energy_gate` | [0, 1] / 0 | 能量 < `energy_gate × 当前能量上限` 时本次决策不评估出招（不抽随机数） |
| `pref_distance_px` | [120, 600] / 300 | 与最近学生的期望距离（原脚本常量 300 改为参数，150 px 的最小舒适距离不变） |

默认值的逐位一致由 `tests/test_ai_boss.c` 验证：显式默认值、`NULL`、预设 script、以及“各字段越界/NaN 但夹紧后等于默认值”三种
tuning，在 3 个种子 × kind 0/1 × 6000 tick 上与旧 `boss_ai_choose` 的输入（含强化选择）、`World` 与 `BossAiState` 逐字节相同。
另验证：`skill_bias` 为 0 的招整局不被接受；`energy_gate = 1` 时出招请求只在能量满时发出；`perk_pref` 1–3 在每次公开时都选中对应偏好表里排名最前的可选项（各 20–29 次公开，0 次不符）。

结构体只能先用 `boss_ai_tuning_default` / `boss_ai_tuning_preset` / `boss_ai_persona_preset` 初始化再改字段；清零的结构体意味着四招都不选。

### 7.2 人格预设（`boss_ai_persona_preset` / `boss_ai_persona_name` / `boss_ai_persona_label`）

8 个行为风格可区分的预设（不改核心规则，只是 `BossAiTuning` 的取值组合；强弱不做保证）：

| id | 名 | 意图 | 主要取值 |
|---|---|---|---|
| 0 | brute 莽夫 | 一有招就出、躲得少、贴近学生，偏便宜招，强化选进攻 | dodge 0.92、attack_rate 1、bias 桃李苑 2 / 金矿 1.4 / 课表 0.7 / 淋浴 0.5、距离 190、perk 进攻 |
| 1 | control 控场 | 偏课表封路与淋浴压场、中等躲避 | dodge 0.96、attack_rate 0.6、bias 课表 2.2 / 淋浴 2 / 其余 0.5、距离 340 |
| 2 | accountant 精算 | 能量满才考虑出招，偏高费用高收益招，强化选经济 | dodge 0.97、attack_rate 0.5、energy_gate 1、bias 淋浴 1.6 / 课表 1.3、perk 经济 |
| 3 | wellness 养生 | 每次都躲、远离学生、很少出手，强化选生存 | dodge 1、attack_rate 0.2、距离 460、perk 生存 |
| 4 | ring_fan 桃李控 | 几乎只放桃李苑 | bias 桃李苑 4 / 其余 0.3、attack_rate 0.7、perk 进攻 |
| 5 | mine_fan 金矿控 | 几乎只放金矿 | bias 金矿 4 / 其余 0.3、attack_rate 0.7、距离 280 |
| 6 | masher 乱按 | 走位与瞄准都很随意 | move_noise 0.3、aim_noise 35°、dodge 0.95、attack_rate 0.6 |
| 7 | balanced 均衡 | 接近 skilled 强度预设，招式与强化用原偏好 | 与 skilled 相同 |

**行为统计（AI 虚拟玩家数据，不是真人数据）**：`node tests/web/ext-boss-persona.mjs`（Wasm，经 `demo_ext_setup_boss_tuning` + `demo_ext_step_ai`），
每个人格 16 局、每局上限 7200 tick（2 分钟）、对手为核心脚本学生（3 人首波）、默认配置 + 强化开（flags 1）、960×720、世界种子 7000001–7000016，2026-12-09 本机实测。
能量占比 = 各招 `energy_spent` / 四招合计；强化占比按 12 个强化的累计等级分类（进攻 3/4/6/7/8，生存 2/9/10，经济 0/1/5/11）。

| 人格 | 能量占比 桃李苑/课表/金矿/淋浴 | 最近学生平均距离 px | 移动占比 | 强化占比 进攻/生存/经济 | 每局强化数 | 每分钟出招 | 每局击倒 | 每局 Boss 受击 | Boss 死亡 |
|---|---|---|---|---|---|---|---|---|---|
| 原脚本（对照） | 0.27 / 0.20 / 0.40 / 0.13 | 298 | 0.61 | 0.10 / 0.39 / 0.51 | 3.81 | 24.0 | 42.1 | 0.00 | 0/16 |
| 莽夫 | 0.70 / 0.04 / 0.26 / 0.00 | 274 | 0.71 | 0.79 / 0.00 / 0.21 | 3.56 | 26.1 | 39.7 | 3.81 | 4/16 |
| 控场 | 0.00 / 0.75 / 0.00 / 0.25 | 299 | 0.61 | 0.10 / 0.39 / 0.51 | 3.56 | 11.2 | 39.8 | 3.06 | 1/16 |
| 精算 | 0.03 / 0.21 / 0.03 / 0.73 | 284 | 0.60 | 0.08 / 0.05 / 0.87 | 3.75 | 9.1 | 44.2 | 1.81 | 0/16 |
| 养生 | 0.18 / 0.41 / 0.23 / 0.18 | 433 | 0.50 | 0.05 / 0.38 / 0.57 | 1.31 | 7.1 | 14.5 | 0.00 | 0/16 |
| 桃李控 | 1.00 / 0.00 / 0.00 / 0.00 | 284 | 0.67 | 0.78 / 0.00 / 0.22 | 3.94 | 25.5 | 44.4 | 2.31 | 0/16 |
| 金矿控 | 0.02 / 0.00 / 0.98 / 0.00 | 294 | 0.64 | 0.11 / 0.34 / 0.55 | 2.94 | 33.0 | 30.0 | 1.81 | 0/16 |
| 乱按 | 0.23 / 0.13 / 0.60 / 0.03 | 309 | 0.76 | 0.09 / 0.34 / 0.56 | 2.00 | 27.4 | 16.8 | 6.25 | 15/16 |
| 均衡 | 0.22 / 0.21 / 0.37 / 0.20 | 298 | 0.66 | 0.10 / 0.36 / 0.54 | 3.69 | 21.9 | 43.6 | 2.56 | 0/16 |

解读与局限：
- 招式组合、距离、移动占比、出招频率在人格间明显不同；测试脚本对其中 10 项差别设了断言（例：桃李控桃李苑占比 > 0.8，养生距离比莽夫远 80 px 以上，乱按移动占比比均衡高 0.1 以上）。
- “生存”偏好与原偏好表差别小：原表本来就把回血、铁饭碗排在最前，且满血时回血不进候选池（F1 规则），养生的生存占比（0.38）与原脚本（0.39）接近，只与进攻型人格（莽夫 0.00）差别明显。
- 乱按 15/16 局、莽夫 4/16 局 Boss 死亡：随机走位与少躲弹对脚本学生的直线弹很敏感（与 E2 的 novice 预设同一现象）。若要用作对决对手，需要另行确认强度是否合适。
- 数值是按这一组 AI 对局粗调的试验起点，没有真人数据；对 NN 学生或真人玩家的表现未测。
- 原生 `test_ai_boss` 另跑每个人格 2 局 × 3600 tick 的冒烟统计（断言桃李控/金矿控占比 > 0.5、养生比莽夫远 60 px 以上）。

## 8. 契约偏差与未覆盖

- **加载校验比契约更严**：契约只写“各维度合法”；实现额外要求 `role` 与槽位一致、`feature_version`/`obs_dim` 与编译期一致、输出头布局与角色一致、隐藏层宽度 ≤ 1024（`AI_MODEL_MAX_HIDDEN`，前向栈缓冲所需）。`tools/train/udnn.py` 不检查这些，训练导出的学生模型必须是单头 9 维、Boss 必须是 9/5/16 三头。
- **新增函数（附加式）**：`ai_cond_features`、`ai_cond_param_index/key`、`ai_aim_direction`、`ai_model_obs_dim`、`ai_model_logit_count`、`ai_argmax`；`AI_MODEL_SLOT_COUNT`、`AI_MODEL_MAX_HIDDEN`、`AI_MODEL_MAX_LOGITS`、`AI_STUDENT_OBS_DIM`、`AI_BOSS_OBS_DIM` 等宏。
- **特征时刻与训练环境的口径**：学生 NN 在 `world_step_ex` 内部（Boss 已移动、弹尚未推进）取特征；训练环境若在两次 `world_step_ex` 之间调用 `ai_student_features`，口径相差不足一个 tick 的弹位移（约 4 px）。Boss 特征总是在两次步进之间取。训练环境应在与部署一致的时刻取特征，或接受这一小差异。
- **内存**：模型槽共静态 2 MiB；`boss_ai.c` 的出招评估在栈上放一个 `ProjectileSpawnBuffer`（约 18 KB）。Wasm 栈 1 MiB（`build-wasm.ps1` 已设）足够。
- **未覆盖**：没有 NN 学生/NN Boss 的强度评测（没有训练出的模型）；没有 Wasm 内的 AI 回放对照（桥接属 A3）；脚本 Boss 没有针对“增援”输入（`reinforce_add` 恒为 0）；真人玩家强度未知。
