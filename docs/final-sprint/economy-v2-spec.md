# 经济系统 v2 核心机制规格：技能递增费（P1 实现依据）

状态（2026-12-10）：**规格。P1 核心机制已在工作树 `feat/econ-v2` 按本文实现（默认关闭，未提交），原生、Wasm 与黄金轨迹验证结果见文末 §14“实现记录”；验收问题的复核与修复见 §14.6，已知限制见 §14.7。契约文档（`CONTRACT.md` 第 10 次修订、`params.md`、`ext-abi.md`）已在工作树同步；网页显示与 P2 评估仍未做。** 以下 §1–§13 为实现前写成的规格原文（“代码未改”等字样指当时状态）。 本文只把 `economy-v2-plan.md` §2 的“递增费”落到可直接实现的程度；能量自动成长按规划 §1.2 **不做**，本阶段只统一访问器。实现时须同步修订 `CONTRACT.md`（§3.2、§4.3 与修订记录）、`params.md`、`ext-abi.md`，并补本文 §11 的测试。

本文所有“现状”结论都在工作树 `D:/ustc-danmaku-econ`（分支 `feat/econ-v2`）按当前代码核对，行号以该工作树为准。证据命令与关键输出见 §12。

与规划的两处偏差（理由见对应章节，实施前请母代理确认）：

1. **配置哈希不换代**（§6）：规划 §2 写“哈希必然换代、759189668 锚点要更新”。本文改用“新键只在非零时追加到哈希流尾部”，默认配置与 v7 补丁的哈希全部不变，同时新键非零时完全受哈希保护，没有缺口。
2. **封顶只用一个参数、与当前上限挂钩，不设 β×基础费**（§2.3）：规划写 `min(β·c_i, 0.8×energy_max_now)`，但参数预算只有“1 个封顶参数”。β×基础费会把最便宜的金矿封在很低的价位，恰好保护了要削弱的那一招；因此封顶只取与当前上限挂钩的一项。

---

## 1. 范围与不变量

- 规则只在纯 C 核心（`packages/core/`）实现；TypeScript 只显示核心导出的数值，不自己算费用。
- 对 Boss 一方生效，**真人 Boss 与 AI Boss 走同一条核心路径**（出招都经 `world_step_ex → consume_requests → attack_try_request_aim / attack_try_request`）。学生没有能量，不受影响。
- **不变量 A（逐位兼容）**：4 个 α 全为 0 时，任何对局的每一 tick 与现状逐位相同；与封顶参数取值无关。由此：经典模式（`?baseline=1`，不施加补丁）与 v7 补丁对局（补丁不含新键）逐位不变，黄金轨迹不变。
- **不变量 B（不会卡死）**：任何时刻 `基础费 ≤ 有效费用 ≤ energy_max_now`。能量回满时四招都付得起；淋浴不会因为涨价永久不可用。
- **不变量 C（不降价）**：有效费用永远不低于强化后的基础费。
- 配置版本仍为 6、Web ABI 仍为 v5、`AI_FEATURE_VERSION` 仍为 1、`DMK_ABI_VERSION` 仍为 1、`packages/core/sources.txt` 不增文件（新函数放进已有的 `world.c`，因此不用改 `CMakeLists.txt` 与 `build-wasm.ps1` 的文件数断言）。

## 2. 递增费公式

### 2.1 记号

| 记号 | 含义 | 类型与来源 |
|---|---|---|
| `p` | 招式 0 桃李苑 / 1 课表 / 2 金矿 / 3 淋浴 | `DemoPattern` |
| `c0` | 强化后的基础费 = `world->cfg.patterns[p].cost` | `int32_t`；“调课”强化会直接改写它（`perks.c:112-113`），所以读它就是“先算强化” |
| `a` | 逐招递增系数，千分比：每被接受一次，后续费用增加 `c0 × a/1000` | `int32_t`，`world->cfg.ext.cost_escalation_permille[p]` |
| `u` | 本局该招**已被接受**的次数 | `uint32_t`，`world->ext.pattern_uses[p]` |
| `E` | 当前有效能量上限 `world_energy_max_now(world)` | `int32_t`；本阶段等于 `world->cfg.energy_max`（已含“扩招”） |
| `r` | 封顶余量，千分比 | `int32_t`，`world->cfg.ext.cost_cap_margin_permille` |

`α_i = a_i / 1000`。全部是整数，**不涉及浮点**。

### 2.2 精确定义

```c
/* world.h 新增（附加式，不改既有签名） */
int32_t world_energy_max_now(const World *world);              /* 本阶段：return world->cfg.energy_max; */
int32_t world_pattern_cost_now(const World *world, DemoPattern pattern);
int32_t world_pattern_cost_cap_now(const World *world);         /* E - floor(E*r/1000)，未与 c0 取大，供导出与诊断 */

int32_t world_pattern_cost_now(const World *w, DemoPattern p) {
    const int32_t c0 = w->cfg.patterns[(int)p].cost;           /* 与现状完全相同的读法 */
    const int32_t a  = w->cfg.ext.cost_escalation_permille[(int)p];
    if (a <= 0) return c0;                                     /* α=0：与现状同一个值，不读 uses、不读上限 */
    const int64_t u   = (int64_t)w->ext.pattern_uses[(int)p];
    const int64_t raw = (int64_t)c0 + ((int64_t)c0 * a * u) / 1000;   /* 非负整数除法 = 向下取整 */
    int32_t cap = world_pattern_cost_cap_now(w);
    if (cap < c0) cap = c0;                                    /* 基础费已高于封顶：不降价，也不再涨 */
    return raw < (int64_t)cap ? (int32_t)raw : cap;
}

int32_t world_pattern_cost_cap_now(const World *w) {
    const int32_t E = world_energy_max_now(w);
    return E - (int32_t)(((int64_t)E * w->cfg.ext.cost_cap_margin_permille) / 1000);
}
```

写成数学式：

```
有效费用(p) = c0                                   若 a_p = 0
            = min( c0 + ⌊c0·a_p·u_p / 1000⌋ ,  max(c0, E − ⌊E·r/1000⌋) )   否则
```

- **线性递增**（第 k 次出招付 `c0 + ⌊c0·α·(k−1)⌋`），不用几何级数：几何级数需要 `pow` 或逐次舍入，且 10 分钟局里使用次数可达数百，指数会瞬间顶到封顶，可调性差。
- `r = 0` 时封顶就是 `E`（不变量 B 的最低保证），所以 `r` 的默认 0 有自然含义，不需要“0 表示未设置”的特例。`r = 200` 时封顶 `= E − ⌊0.2E⌋ = ⌈0.8E⌉`（E=100 → 80；E=132 → 106）。
- 溢出：`c0 ≤ 100`（四招费用硬上界）、`a ≤ 1000`、`u ≤ 2^32−1`，乘积 < 4.3×10^14，`int64_t` 足够；结果 ≤ `cap ≤ E ≤ 200`，安全收回 `int32_t`。`u` 按饱和加法计数（到 `UINT32_MAX` 停住，实际不可达）。
- **原生与 Wasm 逐位一致**：全程是非负 `int64_t` 乘除，Wasm 有原生 i64，不受 `-ffp-contract=off` 与 libm 影响。
- 为什么 `a ≤ 0` 提前返回：保证 α=0 时走与现状**同一个表达式、同一次读取**（`world->cfg.patterns[p].cost`），不依赖“加 0 再取 min 恰好等于原值”的推理；也不读 `pattern_uses`。

### 2.3 封顶为何只挂当前上限、不设 β

- 规划 §1 实测：四招一起涨价时最先付得起的永远是最便宜的金矿，占比反而更偏。`min(β·c0, …)` 会把金矿（v7 基础费 13）封在 β·13，等于保护最需要被涨价的那一招。
- 与 `E` 挂钩的封顶同时解决“淋浴一涨就永久不可用”：v7 淋浴基础费 82，`r=200`、`E=100` 时封顶 80 < 82，按 `max(c0, ·)` 取 82——**淋浴既不涨也不降**；选了“扩招”（v7 幅度 32，E→132）后封顶升到 106，淋浴才开始涨。
- **（验收补注）封顶期间次数照样累计，扩招后会一步跳价**：上一条的“才开始涨”只对“从未用过”成立。`u` 在封顶期间仍 +1，所以已用 10 次的淋浴（a=50‰）在选扩招后价格由 82 直接跳到新封顶 106，而不是从 82,86,90… 重新爬（§2.6 表与 T8 的序列都是从 u=0 算的）。仍满足不变量 B（涨幅 ≤ m，扩招同时回能 m）。本版保留此语义（“随本局该招使用次数上涨”），见 §13 补第 9 条与 §14.7。
- 若之后确实需要“逐招相对封顶”，可作为新的追加键（§3 的扩展规则同样适用），不影响本版。

### 2.4 使用次数何时 +1

- **只在出招被核心接受的原子提交点 +1**，即 `attack.c` 里扣能量的同一处，两条路径都要改：
  - 手动瞄准 `attack_try_request_aim`（`attack.c:119-125`）；
  - 旧自动路径 `attack_try_request`（`attack.c:205-212`，`sim` 的 mixed 脚本与 `test_attack.c` 走这条）。
- 顺序固定为：`cost = world_pattern_cost_now(w, p)`（只算一次）→ 余量检查 → `world->energy -= cost` → `pattern_uses[p]` 饱和 +1 → 推 `DEMO_EVENT_WINDUP_START`，`amount = cost`。本次付的是“+1 之前”的价格，下一次才按新的 `u`。
- 以下情况**都不计数**：`NO_ENERGY` / `BUSY` / `NO_TARGET` / 几何不可行的拒绝；同 tick 多个请求里未被受理的那些（`consume_requests` 只受理招式 ID 最小的一个）；`demo_preview` 预瞄；脚本 AI 规划时调用的 `attack_build_aim_plan`（它是 `const World *`，本来就不能改状态）。
- 计划被接受后的预警/攻击期间费用已锁定（现状即如此，`attack.c` 文件头“cost … frozen for the full plan”）；之后任何涨价、扩招、调课都不退不补。
- **不能用 `ext.stats.pattern[p].accepted` 代替 `pattern_uses`**：统计在 tick 末尾由事件累加，契约 §3.6 规定“只读、不参与任何规则判定”，而且事件缓冲满时 `ATTACK_ACCEPTED` 可能被丢弃（`events.dropped`）而少计。两者在没有丢事件时应相等，作为测试断言（§11）。

### 2.5 与现有强化的作用顺序

| 强化 | 作用对象 | 与递增费的关系 |
|---|---|---|
| 调课 `course_tight` | 改写 `cfg.patterns[1].cost`（×(1−m)，四舍五入，不低于 10） | **先强化后递增**：递增按新的 `c0` 计算，等价于调课折扣也作用在递增部分。课表一旦顶到封顶，封顶是绝对值，折扣会被“吃掉”，直到 `c0·(1+α·u)` 重新低于封顶（见 §13 待确认 3）。候选池判据 `perks_would_change` 仍按基础费比较，不改。 |
| 扩招 `energy_max` | `cfg.energy_max += m` 并立即回能 `+m`（夹到新上限） | 抬高 `E` 从而抬高封顶，已顶格的招会随之变贵。可证明不会因此变得付不起：封顶增量 `= m − (⌊(E+m)r/1000⌋ − ⌊Er/1000⌋) ≤ m`，而能量同时 `+m`（新上限也 `+m`，夹紧不会吃掉这 m），所以“选扩招前付得起 ⇒ 选后仍付得起”。 |
| 挂科返点 `kill_refund` | 击倒时 `energy += round(m×等级)`，夹到上限 | 只改能量，不读费用；夹紧改用 `energy_max_now`（§4）。与递增费无先后依赖。 |
| 提前点名 `quick_windup` | 改四招预警时长 | 与费用无关。 |
| 加课 `energy_regen` | 回能 ×(1+m) | 与费用无关（只影响 10 分钟能量预算，见 §3.3）。 |

同一 tick 内的先后沿用现状：步骤 0 先处理强化选择（`world.c:821-829`），步骤 1 再判定出招，所以同 tick 选的调课/扩招立即影响同 tick 的出招价格。

### 2.6 计算示例（v7 基础费，`r = 200`，`a = 50‰`）

由 `/tmp/econspec/costs.py`（与 §2.2 同一整数算法的 Python 复写）算出，第 1..12 次出招的价格：

| E | 桃李苑 c0=35 | 课表 c0=54 | 金矿 c0=13 | 淋浴 c0=82 |
|---|---|---|---|---|
| 100 | 35,36,38,40,42,43,45,47,49,50,52,54 | 54,56,59,62,64,67,70,72,75,78,80,80 | 13,13,14,14,15,16,16,17,18,18,19,20 | 82（恒定，封顶 80 < 82） |
| 132 | 同上 | …,78,81,83 | 同上 | 82,86,90,94,98,102,106,106,… |

实现后 §11 的用例以这张表为断言数据（须用 C 实现重新核对一次）。

## 3. 参数（参数表末尾追加 5 键）

### 3.1 新键

| ID | 键 | 型 | 默认 | 硬边界 | 调参区间 | 落点（`DemoConfig.ext` 末尾追加） |
|---|---|---|---|---|---|---|
| 62 | `econ.ring.escalation_permille` | 整 | 0 | 0..1000 | 0..150 | `cost_escalation_permille[0]` |
| 63 | `econ.course.escalation_permille` | 整 | 0 | 0..1000 | 0..150 | `cost_escalation_permille[1]` |
| 64 | `econ.mine.escalation_permille` | 整 | 0 | 0..1000 | 0..150 | `cost_escalation_permille[2]` |
| 65 | `econ.shower.escalation_permille` | 整 | 0 | 0..1000 | 0..150 | `cost_escalation_permille[3]` |
| 66 | `econ.cost_cap_margin_permille` | 整 | 0 | 0..700 | 0..300（验收后由 100..300 改，见 §14.6） | `cost_cap_margin_permille` |

```c
/* demo_base.h：DemoExtConfig 末尾追加（demo_config_init 已整体 memset 为 0，无需另写默认值） */
int32_t cost_escalation_permille[DEMO_PATTERN_COUNT]; /* 0..1000：每次被接受后，后续费用 += 基础费 × 值/1000；0 = 关闭 */
int32_t cost_cap_margin_permille;                     /* 0..700：有效费用封顶 = 上限 − ⌊上限×值/1000⌋（再与基础费取大）；0 = 封顶为上限 */
```

```c
/* param_table.c：k_params 末尾追加（下标即 ID，只追加不重排） */
PI("econ.ring.escalation_permille",   ext.cost_escalation_permille[0], 0, 1000, 0, 150),
PI("econ.course.escalation_permille", ext.cost_escalation_permille[1], 0, 1000, 0, 150),
PI("econ.mine.escalation_permille",   ext.cost_escalation_permille[2], 0, 1000, 0, 150),
PI("econ.shower.escalation_permille", ext.cost_escalation_permille[3], 0, 1000, 0, 150),
PI("econ.cost_cap_margin_permille",   ext.cost_cap_margin_permille,    0, 700, 0, 300),   /* 验收后下界 100 → 0 */
```

- **命名为什么用 `econ.` 前缀而不是 `ring.cost_escalation`**：训练环境的默认随机化键集按前缀挑选（`tools/train/env/danmaku_env.c:232-247`，`strncmp(k, "ring.", 5)` 等四招前缀 + 4 个全局键）。若新键以 `ring.` 等开头，会被自动纳入随机化，既改变每局 RNG 抽签的对齐（`build_episode_config` 对每个键都抽一次），也会在 Boss 观测看不到 α 的情况下随机改规则——训练环境默认行为就不再逐位不变。`tools/balance/space.py` 的 `select_keys` 也支持 `ring.*` 这类通配。`econ.` 前缀避开两者；风格仍是现有的“组.字段”小写下划线（对照 `perk.first_wave`、`student.nn_mix_permille`）。
- **整数千分比**：费用与能量都是 `int32_t`，α 用整数千分比使公式全程整数；与既有 `student.nn_mix_permille` 一致。
- **硬边界**：0 合法且为默认；`a=1000` 即每用一次涨 100% 基础费；`r=700` 时封顶 0.3E，对多数招等于“不涨”，无害。任何组合都不影响 `demo_config_validate` 的既有结论（新键与其他字段无交叉约束），满足参数表“任意组合写入后仍合法”的保证。
- **调参区间**：α 0..150‰（金矿 13 费在 150‰ 下约 34 次顶到 80；在 20‰ 下 258 次，见 §3.3 表）；`r` 0..300（封顶 E..0.7E，规划例子 0.8E 在其中；原写 100..300，但默认 0 落在区间外，`space.py` 会把基线 0 夹到 100，搜索表达不了 v7 基线，验收后改为 0..300）。
- `demo_config_validate` 追加范围检查（只增不改既有顺序与结论）：`cost_escalation_permille[i]` 不在 0..1000、`cost_cap_margin_permille` 不在 0..1000 时 `FAIL("economy settings out of range")`（validate 比硬边界宽，直写结构体的测试夹具也能表达 700..1000）。
- `demo_param_count()` 由 62 变为 **67**。

### 3.2 是否加第 6 键“按波衰减”

**结论：默认不加，只预留键名 `econ.uses_decay_permille`（若加则为 ID 67、整、默认 0、硬 0..1000），等 P2 评估给出证据再定。**

| | 加衰减（每清一波 `u ← u − ⌊u·d/1000⌋`） | 不加 |
|---|---|---|
| 利 | 使用次数有稳态，长局后期费用不会全部停在封顶；费用反映“近期”而非“全局”使用 | 严格符合用户原话“随本局该招使用次数上涨”；状态与 UI 简单（“第 n 次”）；少一个与波长耦合的参数 |
| 弊 | 改变用户给的语义（需另行确认）；波长随学生数变化（3→8 人），衰减速度不稳定；多一个搜索维度；与强化的“每 2 波”节奏交织 | 10 分钟以上的极长局，常用招终将顶到封顶 |

为什么没有它也**不会必然退化**（10 分钟口径）：

- 不变量 B 保证顶格只是“贵”，不是“卡死”：顶格时每招 ≤ ⌈0.8E⌉，按基础回能 10/秒约 8 秒一发。
- 是否顶格取决于 α，而 α 在搜索里可控。把一招从 `c0` 推到封顶 `K` 需要 `n* = ⌈(K/c0 − 1)/α⌉` 次、累计约 `n*·(c0+K)/2` 能量。Boss 10 分钟能量预算上界约 `60 + 16.0×600 + 96 + 372 ≈ 1.0×10^4`（开局 60；加课三级 10×1.17³≈16.0/秒；扩招三级 3×32；挂科返点三级约 3 点×124 击倒；三者都是宽松上界，基础预算只有 60+10×600=6060）。v7 基础费、`E=100`、`r=200` 下的实算：

  | a（‰） | 桃李苑 n*/能量 | 课表 n*/能量 | 金矿 n*/能量 | 淋浴 |
  |---|---|---|---|---|
  | 10 | 129 / 7344 | 49 / 3257 | 516 / 23726 | 不涨（82>80） |
  | 20 | 65 / 3702 | 25 / 1662 | 258 / 11848 | 不涨 |
  | 50 | 26 / 1469 | 10 / 657 | 104 / 4784 | 不涨 |
  | 100 | 13 / 725 | 5 / 322 | 52 / 2377 | 不涨 |

  例如金矿 α≤20‰ 时，把全部预算都砸给金矿也顶不到封顶；α=100‰ 时 2.4k 能量就顶格。所以“全部顶到封顶”只在 α 取大时出现，属于搜索可以排除的区域，不是机制必然。
- P2 搜索必须新增两个观测量并设约束（§10）：每招“局末是否顶格”与“首次顶格时刻”；若在最优候选里仍普遍出现“≥3 招在 10 分钟内顶格”，再提议加衰减键。由于 §6 的哈希方案，以后追加这个键对已发布的 v8 内容零迁移。

## 4. 读点清单（以当前代码重新核对）

图例：**→ now** 改为 `world_pattern_cost_now()` / `world_energy_max_now()`；**静态** 保持读配置字段。α=0 时 → now 的读点返回与现状相同的值。

### 4.1 招式费用 `patterns[p].cost`

| # | 位置 | 用途 | 处理 |
|---|---|---|---|
| C1 | `packages/core/core/world.c:294` `world_pattern_available` | 可用判定（视图、快照可用位、AI 可用位与掩码都经它） | → now |
| C2 | `packages/core/core/attack.c:89` `attack_build_aim_plan` | 手动路径余量检查（预瞄 `demo_preview` 也用它报 `NO_ENERGY`） | → now |
| C3 | `attack.c:119` `attack_try_request_aim` | 扣费 | → now（与 C2 同一 world 状态、同一函数，结果相同；实现时在提交处只算一次） |
| C4 | `attack.c:124` 同上 | `WINDUP_START.amount`（统计 `energy_spent` 来自它） | 用 C3 那次算出的值；之后 `pattern_uses[p]++` |
| C5 | `attack.c:163` `attack_try_request` | 旧路径余量检查 | → now |
| C6 | `attack.c:205` 同上 | 旧路径扣费 | 同 C5 那次的值 |
| C7 | `attack.c:211` 同上 | 旧路径事件 amount | 同上；之后 `pattern_uses[p]++` |
| C8 | `packages/core/ai/boss_ai.c:428` `choose_attack_biased` | 脚本 AI 净收益 `gain − MU×费用` | → `MU×(c0 + 溢价×(上限−能量)/上限)`（验收后修订，见 §8、§14.6：全额按有效费用计价会让脚本 Boss 满能量空转；默认调参与人格路径共用此函数） |
| C9 | `packages/wasm/demo_bridge.c:409` 快照第 32+p 字 | 网页显示费用、“差 N” | → now（**v5 字段语义精确化为“当前有效费用”**，布局不变，α=0 逐位相同；理由见 §7） |
| C10 | `apps/sim/main.c:228` mixed 脚本 | 能量够才发请求（避免产生 NO_ENERGY 拒绝） | → now（黄金轨迹用默认配置，不受影响） |
| C11 | `packages/core/core/demo_config.c:316` | 校验 `cost ≤ energy_max` | **静态**（校验的是基础配置；有效费用的上界由不变量 B 保证） |
| C12 | `packages/core/core/perks.c:112-113` 调课 | 改写基础费本身 | **静态**（它就是“强化后的基础费”的来源） |
| C13 | `packages/core/ai/ai_features.c:83-86, 161-172` 配置条件块 | 经参数表下标 0/8/18/27 读四招费用 | **静态**（§8：`ai_cond_features` 只拿 `DemoConfig`，描述的是规则配置，且学生观测共用） |
| C14 | `param_table.c` 表项 / `perks.c:180-182` `perks_would_change` / `sim --dump-params` | 参数读写、候选判定、导出 | **静态** |
| C15 | `apps/desktop/render/hud.cpp:465, 598`、`apps/desktop/game_main.cpp:47` | 旧 Windows 版显示 | **静态**（桌面版只跑经典配置，α 恒 0；不接 v8） |
| C16 | `run_stats.c:39-40`、`tools/train/env/danmaku_eval.c:311`、`danmaku_env.c:628-646` | `energy_spent` 与能量占比 | 无需改，自动反映有效费用（来自事件 amount） |
| — | `pattern_aim.c` | — | 实际**不读** `cost`（`params.md` §1 的“手动路径读取字段”把 cost 列入，是笼统写法；grep 无命中） |
| — | 测试 | `tests/test_ext_stats.c:111`（`energy_spent == accepted × cost`）、`test_aim_release.c:36,53`、`test_attack.c:238`、`test_ai_boss_eval.c:44` 等 | 默认配置下仍成立，不改；新测试另写（§11） |

规划写“cost 的 5 处决策/事件读点”，按当前代码是 **C1–C9 共 9 处要改为有效费用（另有 sim 的 C10）**，差别在于：攻击两条路径各有“检查/扣费/事件”三处，以及规划没有列脚本 AI 的 C8 与快照的 C9。

### 4.2 能量上限 `energy_max`

| # | 位置 | 用途 | 处理 |
|---|---|---|---|
| E1 | `packages/core/core/world.c:866` | 回能夹紧 | → now |
| E2 | `world.c:920` `world_make_view` | `WorldView.energy_max` | → now |
| E3 | `packages/wasm/demo_bridge.c:395` 快照第 11 字 | 网页能量条；`client.ts:82` 要求 `cost ≤ 第 11 字` | → now（与 C9 一起，不变量 B 保证这条校验仍成立） |
| E4 | `packages/core/core/run_stats.c:70` | 满能量空转统计 | → now |
| E5 | `packages/core/core/perks.c:148` | 扩招后能量夹紧 | → now |
| E6 | `perks.c:192` | 挂科返点后能量夹紧 | → now |
| E7 | `packages/core/ai/ai_features.c:399` | 学生观测里的 Boss 能量比例 | → now |
| E8 | `ai_features.c:429` | Boss 观测里的能量比例 | → now |
| E9 | `packages/core/core/demo_config.c:316` | 校验费用 ≤ 上限 | **静态** |
| E10 | `packages/core/ai/boss_ai.c:770` | 人格旋钮 `energy_gate × 上限` | → now（**规划漏列**） |
| E11 | `demo_config.c:278` | 校验 `energy_start ≤ energy_max` | **静态**（**规划漏列**） |
| E12 | `perks.c:93` | 扩招计算新上限 `cfg->energy_max + round(m)` | **静态**（它在改写基础字段本身；**规划漏列**） |
| E13 | `ai_features.c:94`（条件块下标 43 `energy.max`） | 配置条件块 | **静态**（同 C13） |
| E14 | `apps/desktop/render/hud.cpp:577`、`render/scene.cpp:255`（经 `WorldView`）、`game_main.cpp:51` | 桌面显示 | 经视图的两处随 E2 自动变；`game_main` 打印初始配置，静态 |
| — | `world.c:217` | 开局能量 = `energy_start` | 不读上限，不改 |

规划列的 9 处（`world.c:866,920`、`demo_bridge.c:395`、`run_stats.c:70`、`perks.c:148,192`、`ai_features.c:399,429`、`demo_config.c:316`）行号全部核对属实；另外**多出 E10（要改）与 E11、E12、E13（保持静态）**。本阶段 `world_energy_max_now` 恒等于 `cfg.energy_max`，所有 → now 的改动都是纯重构，不新增自动成长。

### 4.3 “统一访问器”的落点

- `world_energy_max_now`、`world_pattern_cost_now`、`world_pattern_cost_cap_now` 声明在 `world.h`、实现在 `world.c`（`perks.c`、`run_stats.c`、`attack.c`、`ai/*.c` 与桥接都已包含 `world.h`），**不新增源文件**。
- `WorldView` 末尾追加 `int32_t pattern_cost_now[DEMO_PATTERN_COUNT]; uint32_t pattern_uses[DEMO_PATTERN_COUNT];`，`energy_max` 字段改填 `energy_max_now`。`WorldView` 只在 C 内部使用（桥接、桌面渲染、`tests/web/*_probe.c`），追加字段不影响任何外部布局。

## 5. 状态：`pattern_uses`

```c
/* world.h：WorldExt 末尾追加（WorldExt 在 World 末尾，既有字段偏移不变） */
uint32_t pattern_uses[DEMO_PATTERN_COUNT]; /* 本局每招被核心接受的次数；规则状态，决定递增费 */
```

| 问题 | 规定 |
|---|---|
| 放哪 | `WorldExt` 末尾（规划建议），`World` 仍是无指针 POD、可整体 `memcpy`。 |
| 重开 | `world_reset` 先 `memset(world, 0, …)`，自动清零；`demo_dispose` 同样清零。不需要额外代码，但测试要断言。 |
| 清波 / 强化选择 / 增援出生 / 学生全灭 | **不清零**（本局累计，不随波清零）。 |
| 是否进入 v5 快照 | **不进入**。v5 快照布局冻结；头部第 60–63 字被 `apps/web/src/wasm/client.ts:72` 断言为 0，绝不能借用。有效费用经已有的第 32+p 字给出（§7）。 |
| 是否进入扩展状态缓冲 | **进入**，用每招组内原“保留”的偏移 9（§7）。 |
| 是否进入回放 | **不进入**。回放只记输入；`pattern_uses` 完全由输入与种子决定，重放自然复现，服务器复算无需改格式。 |
| 是否进入配置哈希 | **不进入**（它是对局状态，不是规则配置）。 |
| 状态哈希 | 仓库中没有世界状态哈希；以 `memcmp(World)` 断言确定性的测试（`test_ai_boss.c`、`test_ext_perks.c` 等）会自动覆盖新字段。 |

## 6. 配置哈希方案：尾部稀疏追加

### 6.1 现状（已核对）

`demo_config_hash`（`param_table.c:195-222`）按 `version、field_w、field_h、5 个 ext 开关`，再对全部 `PARAM_COUNT` 个参数按表序写入。直接追加 5 键会让每个配置的字节流都多出 5 项，默认哈希 759189668、网页 v7 哈希（标准 1652161092、每日 1658368999）、训练环境读出的 539111822、所有已录回放头的 `configHash` 与服务器 `expectedConfigHash` 全部换代。

### 6.2 方案

```c
#define DEMO_PARAM_HASH_DENSE_COUNT 62u  /* v7 及以前的 62 键：定长基础流，永不改变 */

uint32_t demo_config_hash(const DemoConfig *cfg) {
    … 原样：version、场地、5 个 ext 开关 …
    for (uint32_t i = 0u; i < DEMO_PARAM_HASH_DENSE_COUNT; ++i) { … 原样逐个写入 … }
    /* 尾部：ID ≥ 62 的键只在取非零值时写入“键序号 + 值”。 */
    for (uint32_t i = DEMO_PARAM_HASH_DENSE_COUNT; i < PARAM_COUNT; ++i) {
        const uint32_t bits = param_bits(cfg, &k_params[i]); /* 整数按 int32；浮点按位模式，-0 归一为 +0 */
        if (bits != 0u) { h = fnv_u32(h, i); h = fnv_u32(h, bits); }
    }
    return h;
}
```

- **默认值时字节流与现状完全相同**，所以 759189668、v7 的全部哈希、历史回放的 `configHash`、服务器库里 v7 补丁的期望哈希都不变，线上 v7 内容不需要迁移。
- **无歧义**：基础流定长（3+5+62 个 u32），尾部每项都自带键序号，两个不同的非零键集合产生不同的字节流；剩下的只有 FNV-1a 32 位本身的碰撞概率（与现状相同）。
- **非对抗场景下没有保护缺口**：任一新键取非零值都进入哈希；服务器按自己的补丁算 `expectedConfigHash`，客户端少写或多写任一新键都会被拒。但 32 位 FNV-1a 防不住刻意构造的碰撞（复核者 2.9 秒在 400 万组递增系数中找到 444 对同哈希，旧哈希同样如此）；不得把 `configHash` 当作规则身份的唯一凭据（契约第 10 次修订第 4 条）。
- **冻结规则（必须写进契约）**：尾部键的“哈希中性值”是字面量 0，与 `demo_param_default` 无关；因此 ID ≥ 62 的键**默认值必须为 0，且永远不能改默认值**。否则两个默认值不同的构建会对同一字节流给出不同行为。测试断言 `demo_param_default(i) == 0`（i ≥ 62）。以后再追加的键（例如 §3.2 的衰减）一律走尾部规则。
- 参考向量（用临时程序把核心编出来，对默认配置哈希继续按本方案追加计算；实现后须以 C 实现复核，写进 `test_ext_params`）：

  | 配置（其余为默认） | 哈希 |
  |---|---|
  | 默认 | 759189668 |
  | `econ.ring.escalation_permille=50`（ID 62） | 2263431304 |
  | `econ.cost_cap_margin_permille=200`（ID 66） | 1961329774 |
  | ID 62=50、64=80、66=200 | 1905804242 |

### 6.3 `demo_param_count` 62→67 的使用方核对

| 使用方 | 用法 | 67 键时 |
|---|---|---|
| `tests/test_ext_params.c:17` | `CHECK(count == 62u)` | **要改为 67**；`test_hash` 的“任一参数改到另一端哈希就变”“写回原值哈希复原”在尾部方案下仍成立（新键默认 0、硬上界非 0；判定按值而非“是否写过”） |
| `perks.c:180-182` `perks_would_change` | 逐键比较副本 | 新键不被强化改动，比较恒相等，不影响候选池 |
| `packages/wasm/bridge_probe.c:42-47` | 全部键取调参上界，`n_b < 128` | 67 < 128，不会截断；哈希与按契约顺序手工构造的配置对比，自洽 |
| `tests/web/ext-patch-order.mjs:45` | `table.map(...)` 全部键取上界，比较 Wasm 与原生哈希 | 由表推导，不写死 62（第 2 行注释“全部 62 键”需改字）；没有写死该组合的哈希值 |
| `packages/shared/coreSetup.mjs:36` `paramTable` | 按 `_demo_ext_param_count()` 读表 | 自动包含新键 |
| `demo_bridge.c` 待用设置日志 | `EXT_PARAM_LOG_MAX 512` | 足够 |
| `apps/sim/main.c:358-381` `--dump-params` | 打印 count、全部键与默认哈希 | `count` 变 67，`config_hash` 仍 759189668；黄金轨迹不含此输出 |
| `tools/balance/space.py` / `search.py` | 读 dump JSON，按显式键列表 `DEFAULT_KEYS` 选键 | 新键不在默认搜索键里，P2 须显式加入；`select_keys` 通配 `ring.*` 不会误选 `econ.*` |
| `tools/balance/make_patch.py` / `common.py:77` | 补丁校验与中文标签 | 需补 `econ.*` 的中文标签（否则说明文字退回键名）；校验按表自动支持 |
| `apps/server/src/models.mjs:60-110` | 可选加载参数表 JSON 校验补丁 | 服务器部署 v8 时必须同时换新的 dump（否则 v8 补丁报“未知参数键”）；v7 不受影响 |
| `apps/server/src/config.mjs:26-28` 复算 Wasm | 优先读 `DATA_DIR/demo-core.wasm` | **（验收补注）v8 上线前必须先换成含经济系统的 Wasm**，否则 `coreSetup.resolveParam` 对 `econ.*` 抛错，所有 v8 上传判 setup 失败（拒绝式，不误放行） |
| `apps/server/src/validate.mjs:81` `MAX_HEADER_PARAMS` | 回放头 `params` 项数上限 | 原 64 < 67，全表回放头会被拒；验收后改 128 |
| `tools/train/env/danmaku_env.c:178, 233-247` | `dmk_param_count`；默认随机化键按前缀挑 | `econ.` 前缀不被挑中，默认随机化键集仍是 40 个，训练环境默认行为不变；`DMK_MAX_RAND_KEYS`/`DMK_MAX_OVERRIDES`=64，显式列出不超过 64 个即可 |
| `tools/train/danmaku_vec.py:203, 216` | 下标范围检查、遍历键名 | 自动包含 |
| `tools/train/env/danmaku_eval.c:412-417` | 按键名 `demo_param_find` 写参数 | 自动支持 `econ.*` |
| `tools/balance` 历史 `param_table.json` 快照 | 旧运行目录里的 62 键表 | 旧运行照旧可读；新运行生成 67 键表 |
| `ai_features.c` 条件块 | 写死下标 0..45 | 只追加不重排，不受影响 |
| `apps/web` `patchInfo().paramCount` | 补丁项数，不是表键数 | 不受影响 |

结论：尾部方案下，所有遍历 `demo_param_count` 的地方要么自动适应，要么只是断言常数需从 62 改 67；没有发现依赖键数的其他序列化。唯一要随 v8 一起换的是服务器的参数表 JSON（若部署时提供了该文件）。

## 7. 导出（网页显示有效费用与使用次数）

**不新增 Wasm 导出函数**（避免改 `scripts/build-wasm.ps1` 导出列表），复用两处现有缓冲，全部为追加语义，Web ABI 仍为 v5、扩展状态版本仍为 1：

1. **v5 快照第 32–35 字**（`demo_bridge.c:409`）：由“配置费用”改为 `world_pattern_cost_now`。α=0 时逐位相同（黄金快照不变）。这样 `hud.ts:348-357` 与 `touchControls.ts:288-305` 的费用显示与“差 N”自动按有效费用工作，并与第 36–39 字的可用位一致；若保持旧语义，涨价后会出现“显示够、却不可用”的矛盾。`client.ts:82` 的 `cost ≤ 第 11 字` 校验由不变量 B 保证仍成立。**这是 v5 字段语义的精确化，需在契约修订记录中登记。**
2. **扩展状态缓冲**（契约 §4.3，原保留字）：

   | 字 | 内容 |
   |---|---|
   | 32 + 12·p + 9 | `pattern_uses[p]`（本局被接受次数） |
   | 32 + 12·p + 10 | `world_pattern_cost_now(p)`（当前有效费用，与快照 32+p 相同） |
   | 32 + 12·p + 11 | 强化后的基础费 `cfg.patterns[p].cost` |
   | 88 | `world_energy_max_now` |
   | 89 | `world_pattern_cost_cap_now`（未与基础费取大的封顶） |
   | 90–95、31 | 仍保留 0 |

   `packages/shared/extState.mjs` 的 `decodeExtState` 在每招对象里加 `uses`、`costNow`、`costBase`，顶层加 `economy: { energyMaxNow, costCapNow }`；`diffExtState` 由 flatten 自动覆盖这些字段（原生/Wasm 对照即包含新状态）。旧核心对这些字返回 0：基础费硬下界 ≥5，所以 `costBase === 0` 可作“旧核心未提供”的判据，网页此时回退到快照费用、不显示次数。同步更新 `extState.d.ts`。
3. 网页只做显示（例如“金矿 第 12 次 · 18 能量（基础 13）”），不得在 TS 里按公式推算价格。递增费是公开规则，按规划 §1.1 须在菜单与成绩单说明。

备选（不推荐）：新增 `demo_ext_pattern_econ(uint32_t pattern, uint32_t field)`（field 0 有效费用、1 基础费、2 次数、3 封顶），纯增量，但要改导出列表。

## 8. Boss 脚本 AI 与 NN 特征

- **脚本 AI**（`boss_ai.c`）：可用判断全部经 `world_pattern_available`（`:374, 457, 461, 776`），自动使用有效费用；净收益里的费用项 C8（`:428`）改为“基础费全额 + 溢价按能量稀缺度折算”，即 `MU × (c0 + (有效费用 − c0) × (上限 − 能量)/上限)`（验收修订：原写“改为有效费用”会让脚本 Boss 在满能量、四招都付得起时长期空转，见 §14.6）；`energy_gate` E10（`:770`）改为 `energy_max_now`。α=0 时与现状逐 tick 一致（`test_ai_boss.c` 现有对照覆盖）。
- **NN 观测**：`AI_FEATURE_VERSION` 保持 1、维度保持学生 140 / Boss 232，网页内嵌的 t1–t4 与 Boss 模型、服务器模型库都继续可装入。
  - Boss 观测的“四招当前可出位”（`ai_features.c:436-439`）与出招头掩码 `ai_boss_skill_mask`（`:564-571`）经 `world_pattern_available`，自动跟随有效费用——付不起时位翻 0、掩码屏蔽该招。
  - 两处能量比例 E7/E8 的分母改为 `energy_max_now`（本阶段数值不变）。
  - 配置条件块（含四招基础费与 `energy.max`）**保持静态**：`ai_cond_features` 只接收 `DemoConfig`，学生观测共用，且训练环境以它反映参数随机化。改成有效费用等于暗改特征含义，留到 P3 与“新增费用/次数特征”一起决定（届时递增 `AI_FEATURE_VERSION` 并全量重训）。
- 现有 NN 模型从未见过递增费：α>0 下的 NN Boss 只能靠可出位翻转感知，行为与强度**未验证**；规划 P2 先用脚本 Boss 评估。

## 9. 公开规则与模式

- 新参数只随补丁 v8 进入 standard / daily / duel；classic 分支硬要求 `patchVersion === 6`，不施加任何参数。
- 对决双方各自一个世界、同一补丁，规则相同。
- 规划 §2 的发布约束继续有效：v8 不在试玩日推送、不内嵌、不改线上；离线单文件与 VPS 必须同批发布；客户端先改为按版本索引补丁。

## 10. 给 P2 评估/搜索的接口要求（不属于 P1 核心）

- `danmaku_eval` 在每局结束时输出每招 `uses`、`final_cost_now`、`final_cost_base`、`saturated`（`cost_now == max(c0, cap) && a>0 && raw ≥ cap`）与首次顶格 tick（评估器每 tick 调 `world_pattern_cost_now` 自行记录即可，不进核心统计）。
- 搜索把 4 个 α 与 `r` 加入键集（显式列出，`econ.*`），加约束“10 分钟内顶格招数中位 ≤ 2”；按规划 §3 分开报告次数占比与能量占比。

## 11. 测试计划

新增 `tests/test_ext_econ.c`（根 `CMakeLists.txt:33` 以 `tests/test_*.c` 通配自动注册），并修改少量既有测试。全部用例在实现后才运行；本文不声称任何一条已通过。

| # | 用例 | 断言要点 |
|---|---|---|
| T1 | 参数表形状 | `demo_param_count()==67`；ID 62..66 的键名、`is_int==1`、默认 0、硬边界/调参区间如 §3.1；`demo_param_default(i)==0`（i≥62，尾部冻结规则）；`test_ext_params.c:17` 改为 67 |
| T2 | 哈希 | 默认仍 759189668；§6.2 三个参考向量；任一新键写非零→哈希变、写回 0→复原；`-0` 不适用（整数键）；ID 0..61 的写入结果与改动前相同 |
| T3 | α=0 逐位相同 | (a) 默认配置 vs 只设 `r=300`：同种子同脚本跑 7200 tick，逐 tick 比较 `World`（先把副本里的 `cfg.ext.cost_cap_margin_permille` 抹平再 `memcmp`）与 `WorldView`；(b) 只给一个从未出过的招设 α（如 mixed 外的单招脚本）同样逐位相同；(c) `bash scripts/check-golden.sh` 46 项全过、`node tests/web/compare-core.mjs` 36,010 份快照与黄金逐字节相同、`tests/web/ext-default-path.mjs`、`tests/web/patch-v7.mjs`（1652161092 / 1658368999 / 759189668 不变） |
| T4 | 第 k 次费用 | 满能量、零回能、手动把攻击状态复位，连续 12 次接受同一招，逐次核对 `WINDUP_START.amount`、能量差与 §2.6 表（桃李苑、课表含顶格、金矿）；`energy_spent == Σ 实付` |
| T5 | 封顶 | v7 淋浴（82，E=100，r=200）恒 82；扩招到 E=132 后序列 82,86,…,106 后恒定；随机模糊（c0∈[5,100]、a∈[0,1000]、u∈[0,10^6]、E∈[c0,200]、r∈[0,1000]）断言 `c0 ≤ cost_now ≤ max(c0, E)` 且 `cost_now ≤ E` |
| T6 | 淋浴不卡死 | 四个 α 取 1000、r=0，脚本 Boss 跑 36000 tick：每 tick 若 `energy ≥ energy_max_now`、空闲且有存活学生，则四招 `world_pattern_available` 全为真；淋浴在后 1/3 局内仍有接受 |
| T7 | 只在接受时 +1 | NO_ENERGY / BUSY / NO_TARGET / 几何拒绝、同 tick 多请求的落选者、`attack_build_aim_plan`、`demo_preview` 都不改 `pattern_uses`；无丢事件时 `pattern_uses[p] == stats.pattern[p].accepted` |
| T8 | 与强化组合 | 调课：选中后 `cost_now` 按新 c0 计算（v7 m=0.12：54→48→42→37 各自的序列）；扩招：任一状态下选扩招前付得起的招选后仍付得起，且费用增量 ≤ m；挂科返点：能量夹到 `energy_max_now`、费用不变；提前点名不改费用 |
| T9 | 重开清零 | 出若干招后 `world_reset` → 四招 `pattern_uses==0`、`cost_now==c0`；清波、选强化、增援出生后不清零 |
| T10 | AI | 脚本 Boss：α=0 时与改动前逐 tick 一致（沿用 `test_ai_boss.c`）；α>0 时“能量介于基础费与有效费用之间”时 Boss 观测可出位与掩码为 0；`ai_boss_obs_dim/ai_student_obs_dim` 与 `AI_FEATURE_VERSION` 不变，现有内嵌模型 `ai_model_load` 仍成功 |
| T11 | 原生 vs Wasm | `tests/web/ext-common.mjs` 的 `SCENARIOS` 增一个 v8 场景（例：patchVersion 8，α=30/40/60/20、r=200，强化开，脚本 Boss，≥14000 tick），`tests/web/ext-native-compare.mjs` 逐字段对照（含新解码字段）；`web_bridge_probe` 全部键取上界的哈希与手工构造一致；`ext-patch-order.mjs` 原生/Wasm 哈希一致 |
| T12 | 导出 | 快照第 32+p 字 == 扩展状态 `costNow` == `world_pattern_cost_now`；`client.ts` 的 `cost ≤ energyMax` 校验在 T6 全程不报错（浏览器冒烟用 v8 预览补丁跑一局） |

## 12. 本次核对的命令与输出（基线事实，已验证）

以下只证明“现状”与本文引用的数字，不证明任何新机制。

1. 构建与原生测试（工作树原样）：
   `npm.cmd run build:native` → `100% tests passed out of 23`（`Total Test time (real) = 11.95 sec`）。
2. 参数表键数与默认哈希：
   `build/native/sim.exe --dump-params | head -4` → `"config_version": 6`、`"config_hash": 759189668`、`"count": 62`；`grep -c '"key"'` → `62`。
3. 黄金轨迹守门：
   `bash scripts/check-golden.sh --no-build` → `== 汇总: PASS=46 FAIL=0 ==`、`ALL PASS`。
4. 尾部哈希参考向量：临时程序 `/tmp/econspec/tailhash.c`（仓库外；链接 `packages/core/sources.txt` 全部源文件，`-O1 -ffp-contract=off`，对默认配置调用现有 `demo_config_hash`，再按 §6.2 继续 FNV）输出：
   `default=759189668 count=62`、`ring_alpha50=2263431304`、`margin200_only=1961329774`、`ring50_mine80_margin200=1905804242`。
5. 费用序列与顶格预算：`python -I /tmp/econspec/costs.py`（§2.2 公式的整数复写）输出即 §2.6 与 §3.2 的两张表，例如 `100 course [54, 56, 59, 62, 64, 67, 70, 72, 75, 78, 80, 80]`、`a= 20 [... 'mine:n*=258,E*=11848', 'shower:n*=0,E*=0']`。
6. 读点：`grep -rn -E "\.cost|energy_max" packages/core/core/*.c packages/core/ai/*.c packages/wasm/*.c apps/sim` 的命中即 §4 两张表（另在 `boss_ai.c:770` 发现 `energy_gate × energy_max`，规划未列）。
7. 随机化前缀：`tools/train/env/danmaku_env.c:232-247` 的 `default_rand_keys` 用 `strncmp(k, "ring.", 5)` 等前缀挑键（§3.1 命名依据）。
8. 网页校验：`apps/web/src/wasm/client.ts:72` 断言快照第 60–63 字为 0，`:82` 断言 `cost > 0 && cost <= 第 11 字`（§5、§7 依据）。

## 13. 待母代理/用户确认

1. **哈希不换代**（§6）取代规划“哈希必然换代”的写法，并新增“尾部键默认值永远为 0”的冻结规则。
2. **快照第 32–35 字改为有效费用**（§7）属 v5 字段语义精确化（默认逐位相同），需作为契约修订登记。
3. **调课与顶格**：课表顶到封顶后，调课折扣被封顶吃掉（§2.5）。若希望折扣在顶格后仍生效，需改为“先递增与封顶、后乘 (1−m)”，那就要改调课“直接改写基础费”的冻结语义，本文未采用。
4. **扩招会抬高已顶格招的价格**（每级至多 +m，且可证明不会因此付不起）。若不希望如此，可把封顶挂在开局上限而非当前上限，但这与“与有效上限挂钩”的要求相反。
5. **v7 下淋浴在 E=100、r≥180 时完全不涨价**（82 高于封顶）。这符合“淋浴占比偏低、不该再削”的现状，但意味着 `econ.shower.escalation_permille` 只在扩招后起作用。
6. **线性递增**而非几何递增；不加按波衰减（§3.2），P2 有证据再议。
7. NN 条件块保持基础费（§8）；是否加“费用/次数”特征仍按规划在 P3 决定。
8. UI 与报告里递增费的公开说明文案（规划 §1.1 要求公开）由网页任务撰写。

## 13 补. 验收新增待确认

9. **封顶期间是否计次**（§2.3 补注）：当前实现计次，扩招后一步跳价。若希望“扩招后从顶格前的位置重新爬”，需改为封顶期间不计次或记录“有效次数”，属规则语义变更，未做。
10. **脚本 Boss 费用项的折算方式**（§8）：按能量稀缺度线性折算溢价是脚本 AI 的选择启发式，不是规则；P2 报告须注明评估用的是这一版脚本。

## 14. 实现记录（2026-12-10，工作树 `D:/ustc-danmaku-econ`，分支 `feat/econ-v2`，未提交）

本节区分**已实现**、**已验证**（附命令与关键输出）与**未做/未验证**。全部结果是 AI 脚本/模型对局与单元测试，不是真人试玩数据。

### 14.1 改动文件（`git diff --stat`：17 个已跟踪文件 +193/−26，另新增 `tests/test_ext_econ.c` 633 行）

| 文件 | 内容 |
|---|---|
| `packages/core/core/demo_base.h` | `DemoExtConfig` 末尾追加 `cost_escalation_permille[4]`、`cost_cap_margin_permille`（`demo_config_init` 的整体 memset 即默认 0） |
| `packages/core/core/world.h` | `WorldExt` 末尾追加 `uint32_t pattern_uses[4]`；`WorldView` 末尾追加 `pattern_cost_now[4]`、`pattern_uses[4]`；声明 `world_energy_max_now`、`world_pattern_cost_now`、`world_pattern_cost_cap_now` |
| `packages/core/core/world.c` | 三个访问器（§2.2 原式，`a <= 0` 提前返回 `cfg.patterns[p].cost`）；C1、E1、E2 改读访问器；视图填新字段 |
| `packages/core/core/attack.c` | C2；手动路径 C3/C4 与旧路径 C5/C6/C7 各在提交处只算一次有效费用，顺序“扣能量 → `attack_count_use`（饱和 +1）→ 推 `WINDUP_START`(amount = 实付)” |
| `packages/core/ai/boss_ai.c` | C8 净收益费用项、E10 `energy_gate` 分母改读访问器；删去因此不再使用的局部变量 `cfg` |
| `packages/core/ai/ai_features.c` | E7、E8 能量比例分母改为 `world_energy_max_now`；配置条件块（C13/E13）保持静态 |
| `packages/core/core/perks.c` | E5、E6 夹紧改读访问器；调课（C12）与扩招写基础字段（E12）不变 |
| `packages/core/core/run_stats.c` | E4 |
| `packages/core/core/param_table.c` | 表尾追加 ID 62..66（§3.1 原样）；`demo_config_hash` 改为“前 62 键定长基础流 + ID≥62 非零尾部追加（序号 + 值位）” |
| `packages/core/core/demo_config.c` | validate 追加两条范围检查（0..1000），失败信息 `economy settings out of range`；不改既有检查顺序 |
| `packages/wasm/demo_bridge.c` | E3（快照第 11 字）、C9（快照第 32+p 字 = 有效费用）；扩展状态字 32+12p+9/10/11 = 次数/有效费用/强化后基础费，88 = 当前上限，89 = 封顶（未与基础费取大）。**未新增导出函数**，ABI v5、扩展状态版本 1 不变 |
| `apps/sim/main.c` | C10 mixed 脚本能量判断改读有效费用（任务清单未列 `apps/sim`，但规格 C10 要求；黄金轨迹用默认配置，不受影响） |
| `tests/test_ext_econ.c`（新） | §11 T1–T10 与 α>0 冒烟；由根 `CMakeLists.txt` 的 `tests/test_*.c` 通配自动注册，未改 CMake |
| `tests/test_ext_params.c` | 键数断言 62 → 67；默认哈希锚点 759189668 **未改** |
| `tests/test_attack.c` | 该窄测试不链接 `world.c`，补一个 `world_pattern_cost_now` 测试内桩（α=0 时返回基础费，α≠0 返回 −1 使断言失败而非静默分叉） |
| `tests/web/ext-common.mjs` | `SCENARIOS` 末尾追加 `econ-escalation`（§11 T11；只追加，前 4 项下标不变） |
| `tests/web/ext-native-compare.mjs` | 对新扩展状态字做原生/Wasm 原始字节对照，并断言“扩展状态有效费用 = 快照第 32+p 字” |
| `tests/web/ext-patch-order.mjs` | 只改第 2 行注释（“全部 62 键” → “全部键（v8 起 67 个）”） |

`packages/core/sources.txt` 未改（无新增核心源文件），`CMakeLists.txt`、`scripts/build-wasm.ps1` 未改。`apps/web`、`apps/server`、`packages/shared`、`tools/train/env` 源码未改。

### 14.2 读点落实（§4）

- 费用：C1 `world.c:294`、C2 `attack.c:97`、C3/C4 `attack.c:128-136`、C5/C6/C7 `attack.c:161,175,217-225`、C8 `boss_ai.c:427`、C9 `demo_bridge.c:410`、C10 `apps/sim/main.c:228` → **已改为有效费用**。C11 validate、C12 调课、C13 条件块、C14 参数表/`perks_would_change`/dump、C15 桌面版 → **保持静态**（未动）。C16 `run_stats`/评估器/训练环境的能量统计来自事件 amount，**未改，自动反映实付**（T4 断言 `energy_spent == Σ实付`）。
- 上限：E1 `world.c:901`、E2 `world.c:955`、E3 `demo_bridge.c:395`、E4 `run_stats.c:70`、E5 `perks.c:148`、E6 `perks.c:193`、E7/E8 `ai_features.c:399,429`、E10 `boss_ai.c:769` → **已改为 `world_energy_max_now`**（本阶段恒等于 `cfg.energy_max`，纯重构）。E9/E11/E12/E13 与桌面 `game_main.cpp` → **保持静态**；桌面 `hud.cpp:577`、`scene.cpp:255` 经 `WorldView` 自动跟随（桌面版本轮未编译验证）。

### 14.3 已验证（命令与关键输出）

1. `npm.cmd run build:native` → `100% tests passed out of 24`（原 23 项 + 新 `test_ext_econ`；`Total Test time (real) = 19.59 sec`）。
2. `build/native/test_ext_econ.exe` → `test_ext_econ: 434918 checks, 0 failures`。覆盖：T1 表形状（67 键、ID 62..66 键名/边界/默认 0、尾部冻结规则 `demo_param_default(i)==0`）；T2 哈希（默认 759189668；ring α=50 → 2263431304、margin=200 → 1961329774、62=50/64=80/66=200 → 1905804242，与 §6.2 参考向量一致；5 个新键非零改哈希、写回 0 复原、互不相同）；§2.6 三招 12 次价格表与淋浴恒 82；20 万次模糊（`c0 ≤ cost ≤ E` 且与独立复写逐值相同）；T4 真实出招路径（手动瞄准 + 旧路径）逐次 `WINDUP_START.amount`、能量差与 §2.6 表一致；T7 NO_ENERGY/BUSY/NO_TARGET/同 tick 落选/纯几何工厂不计数；T3 α=0 两组逐 tick `memcmp(World)`（只改 r=300 跑 7200 tick；只给未出过的淋浴设 α=1000 跑 3600 tick）全部相同；T8 调课序列 54→48→42→37 各自递增、扩招后淋浴 82,86,90,94,98,102,106,106、3000 组随机状态“选扩招前付得起 ⇒ 选后仍付得起且涨幅 ≤ m”、挂科返点夹到当前上限且费用不变、提前点名不改费用；T9 清波/选强化不清零、`world_reset` 清零、视图新字段；T10 能量介于基础费与有效费用之间时 Boss 观测可出位与技能掩码为 0，`AI_FEATURE_VERSION==1`、观测维度 140/232 不变。
3. `bash scripts/check-golden.sh --no-build`（在 1 之后）→ `== 汇总: PASS=46 FAIL=0 ==`、`ALL PASS`。
4. `build/native/sim.exe --dump-params` → `"config_version": 6`、`"config_hash": 759189668`、`"count": 67`，ID 62..66 五个 `econ.*` 键默认 0。
5. Wasm 工具链可用（emcc 6.0.11）：`npm.cmd run build:wasm` → `Built ...apps/web/public/wasm/demo-core.mjs`（该目录被 `.gitignore` 忽略）。`npm.cmd run test:core` → 退出码 0，`ticksCompared: 36010`、`maxFloatDelta: 0`。
6. `node tests/web/ext-native-compare.mjs` → `61 checks, 0 failures`（含新场景 `econ-escalation` 14000 tick：`uses=1,1,24,0 costNow=36,56,31,82 costBase=35,54,13,82 energyMaxNow=100 capNow=80`，原生与 Wasm 经济字逐字节一致）；`ext-smoke.mjs` → `133 checks, 0 failures`；`ext-edges.mjs` → `42 checks, 0 failures`；`ext-patch-order.mjs` → `47 checks, 0 failures`（67 键全取调参上界时原生/Wasm 哈希同为 3830872875）。
7. α=0 时 Wasm 改动前后逐 tick 对照（临时脚本 `.sprint-logs/econ-check/head-vs-new.mjs`，用 `git archive HEAD` 的源码另建基线 Wasm 于被忽略目录 `.sprint-logs/head-src/out`）：4 个既有扩展场景 + 3 个 v7 补丁场景（标准 1137×608 脚本 Boss 14000 tick、每日 960×720 NN Boss、JS 驱动强化/增援）共 35259 tick，快照全字节与扩展状态（新字抹 0 后）全部相同，`failures: 0`；配置哈希两版相同，含每日 v7 的 **1658368999**。
8. `npm.cmd run build:web && npm.cmd run build:standalone` → 生成 `build/release/ustc-danmaku-endless.html`（2505989 字节；**未触碰 `demo/ustc-danmaku.html`**）；随后 `node tests/web/patch-v7.mjs` → `{"passed":true,"checks":9}`（标准/每日页面哈希等于 Node 端按补丁算出的值，经典模式 759189668）；`test:input`、`test:browser`、`test:endless`、`test:mobile` 退出码均为 0。
9. 训练侧：`bash tools/train/env/build.sh` 构建 `danmaku_env.dll` 与 `danmaku_eval.exe` 成功；`D:/ustc-danmaku/.venv/Scripts/python.exe -B -m unittest tools.train.tests.test_danmaku_env tools.train.tests.test_patch_params` → `Ran 21 tests ... OK (skipped=4)`（只读使用主目录虚拟环境的解释器；系统 Python 缺 torch，同一测试在系统 Python 下因 `ModuleNotFoundError: torch` 失败，与本改动无关）。`DmkEnvConfig` 是训练环境自己的结构体，`DemoConfig` 变长不影响 ctypes 布局校验。

### 14.4 α>0 冒烟（AI 对局，不是平衡结论）

- `test_ext_econ` 内 `econ_smoke`（v7 基础费 35/54/13/82，四招 α=30‰、r=200，强化开，脚本 Boss kind 0，每局 36000 tick）：4 个种子全部跑满、无崩溃，每 tick 断言 `c0 ≤ 有效费用 ≤ 当前上限` 零违反。例：种子 3 `E=160 cap=128 uses=[34,24,107,24] cost_now=[70,92,54,128]`，淋浴最后一次接受在 tick 32275；种子 1 未选扩招（E=100），淋浴恒 82。
- 评估器（**未改** `danmaku_eval.c`，参数按键名写入）：`build/train-env/danmaku_eval.exe .sprint-logs/econ-check/eval-smoke.json`，8 种子 × 36000 tick、强化开、脚本 Boss。α=30‰/r=200 与同费用 α=0 对照：每招平均实付 桃李苑 35→49.2、课表 54→67.45、金矿 13→28.2、淋浴 82→92.74；次数占比 14.2/6.3/54.7/24.9% → 17.4/11.0/56.9/14.7%；8 局淋浴接受数 3..41（每局都 >0）；击倒总数 2712 → 1601，满能量空转比例 0.129 → 0.255。
- 极端值 T6（四招 α=1000‰、r=0，默认费用）：可用性不变量（能量满、空闲、有目标时四招都可出）在 22069 个检查 tick 上零违反；**但脚本 Boss 在四招都顶到 100 后几乎不再出招**（前 2/3 局 24000 tick 只出 6 招，满能量空转 22052 tick）——这是脚本净收益规则 `gain − MU×费用` 的选择，不是核心卡死；后 1/3 改用“淋浴可出就请求”的驱动，淋浴被接受 18 次。P2 搜索高 α 区域时须把“Boss 空转/拒绝出招”作为观测量。

### 14.5 未做 / 未验证

- **契约文档未同步**：`CONTRACT.md`（§3.2、§4.3、修订记录）、`params.md`、`ext-abi.md` 尚未修订（本任务限定改动范围）；§13 待确认 1（哈希不换代 + ID≥62 默认值永远为 0 的冻结规则）与 2（快照第 32–35 字语义精确化）**按规格实现了，但仍需母代理/用户在契约中登记确认**。
- `packages/shared/extState.mjs`/`.d.ts` 未加 `uses/costNow/costBase/economy` 解码（属网页阶段）；因此 `diffExtState` 目前不比较新字，本轮改由 `ext-native-compare.mjs` 的原始字节检查覆盖。
- `demo_preview` 不计数只由“`attack_build_aim_plan` 是 `const World *`”保证，未单独写桥接测试。
- 评估器 §10 的 P2 输出（每局 `uses`、`final_cost_now`、`saturated`、首次顶格 tick）未加：主目录已有新提交 `aab7a5c` 改了 `danmaku_eval.c` 同一段输出，为避免合并冲突本分支未动该文件；建议先把本分支变基到 `aab7a5c` 再加。
- `tests/web/ext-default-path.mjs` 因缺少历史基线 `.sprint-logs/baseline-demo-core.wasm` 输出 SKIP（第 7 条的 HEAD 对照替代其作用）；`tests/web/compare-endless.mjs` 缺输入文件 `build/web-validation/endless-inputs.json` 未运行。
- 桌面版（`apps/desktop`）本轮未编译。NN Boss 在 α>0 下的行为与强度未评估；UI 与成绩单的公开说明未写。

### 14.6 验收问题复核与修复（2026-12-10）

逐条复核，全部成立（依据见各条）；能低成本修的已修，其余登记于 §14.7。全部数字是脚本/AI 对局与单元测试，不是真人数据。

1. **阻断：C8 让脚本 Boss 满能量空转（成立，已修）。** 复核驱动 `build/verify-econ/idle.c`（被忽略目录，未入库；v7 基础费 35/54/13/82、强化开、脚本 Boss kind 0、8 种子 × 36000 tick；`gcc -O2 -ffp-contract=off` 链接 `sources.txt` 全部源文件）。修前：`a=0 r=200 → uses/run=183.8 idle_full=0.119 kills/run=334.9`；`a=30 → 120.9/0.329/182.8`；`a=80 → 58.1/0.623/78.0`；`a=150 r=100 → 33.1/0.761/37.3`；`a=1000 r=0 → 7.5/0.937/6.0`；各档 `no_energy=0`（主动不出招，不是付不起）。数值与复核者略有出入（驱动细节不同），趋势一致。
   修法（`boss_ai.c` 新增 `attack_cost_term`）：费用项 = `MU × c0 + MU × (有效费用 − c0) × (上限 − 能量)/上限`。满能量时攒能只会溢出，溢价不计；能量越少越接近全额。α=0 时溢价恒 0、不进分支，与改动前逐位相同。修后同一驱动：`a=0 → 183.8/0.119/334.9`（不变）；`a=30 → 175.0/0.014/237.1`；`a=80 → 125.0/0.004/176.3`；`a=150 r=100 → 100.0/0.003/148.0`；`a=1000 r=0 → 74.1/0.006/131.9`；`no_energy` 仍全为 0。每次出招平均实付随 α 上升（34.8 → 46.2 → 60.3 → 72.2 → 95.2），经济规则仍在起作用，只是脚本不再拒绝出招。
   评估器同口径（`build/train-env/danmaku_eval.exe .sprint-logs/econ-check/eval-smoke*.json`，8 种子 × 36000 tick）：α=0 输出与修前逐项相同（`kills_total 2712`、`energy_full_idle_ratio 0.128934`）；α=30‰/r=200 由修前 `kills_total 1601 / idle 0.255` 变为 `1817 / 0.0168`。新增回归 `test_ext_econ` 的 `test_script_spends_at_full`（α=80、r=200、2 种子）：`idle_full_ratio=0.004 uses=239 no_energy=0`，断言 < 0.05。
   **P2 须知**：评估结论依赖脚本 Boss 的这一费用启发式；NN Boss 未受影响，也未评估。
2. **扩展状态原始字节变化（成立，属设计，已登记）。** α=0 时原保留字 9..11、88、89 非零（次数随出招增长、基础费、上限、封顶），快照、配置哈希、轨迹不变。`ext-abi.md` §3、契约 §4.3 与第 10 次修订第 5 条已写明“抹去这 14 字后相同”、版本仍为 1。
3. **契约/ABI 文档未同步（成立，已修）。** `CONTRACT.md` 新增第 10 次修订（67 键、尾部哈希、冻结规则、哈希安全边界、扩展状态新字、快照 32–35 字语义、部署顺序、固定上限、脚本费用项），§3.2 代码注释与“62 键”处、§4.3 表格同步；`ext-abi.md` 第 9..11、88、89 字；`params.md` 新增 `econ.*` 小节与哈希说明。
4. **共享解码器不解码经济字（成立，已修）。** `packages/shared/extState.mjs` 每招加 `uses/costNow/costBase`、顶层加 `economy.{energyMaxNow,costCapNow}`；`diffExtState` 由 flatten 自动覆盖。`ext-native-compare.mjs` 增加“解码结果 = 原始字”检查。服务器 `normalizeExtStats` 只挑已知字段，不受影响（服务器单元 86 项通过）。`extState.d.mts` 已声明新字段，`apps/web` 下 `tsc --noEmit` 退出码 0。
5. **32 位哈希可被刻意碰撞（成立，旧性质，已登记）。** §6.2 “没有保护缺口”改为“非对抗场景下”；契约第 10 次修订第 4 条写明客户端不得把 `configHash` 当规则身份唯一凭据。`shell.ts`、`gallery/replayPlayer.ts` 的用法未改（网页阶段处理）。
6. **固定上限（成立；部分已修）。** `apps/server/src/validate.mjs` 的 `MAX_HEADER_PARAMS` 64 → 128；`packages/wasm/bridge_probe.c` 加 `CHECK(demo_param_count() <= 128u)`。训练环境 `DMK_MAX_RAND_KEYS/OVERRIDES` 仍为 64（改动牵涉 `DmkEnvConfig` 布局与 ctypes，登记为限制）。
7. **`tools/balance` 语义（成立，已修）。** `common.py` 新增 `ECON_ZH`、`ECON_DIRECTION`（四个递增系数 −1，封顶余量 +1）；`iterate_steps.py` 新增 `upgrade_cached_table`：缓存表是当前表的前缀时升级并写回，非前缀时报错，sim 不可用时沿用缓存。实测：62 键缓存 → `upgraded 67 True`；改动首项的缓存 → `rejected ok`。`config_version`/`config_hash` 仍不能区分 62/67 键表（登记）。
8. **冻结规则与部署顺序（成立，已修）。** `test_ext_econ` 增加：尾部键全为整数键；全部 67 键默认值落在调参区间内；前 62 表项摘要 = 1009750954（临时程序 `build/verify-econ/digest.c` 分别链接 `git archive HEAD` 与工作树核心：`count=62 digest=1009750954` / `count=67 digest=1009750954`）。契约写入“取 0 必须与该键出现前逐位同行为”“浮点尾部键须拒绝非有限值”和“v8 上线前先换服务器 Wasm 与参数表”。
9. **封顶期间计次导致扩招跳价（成立，语义保留，已登记）。** §2.3 补注、`params.md`、§13 补第 9 条。
10. **经济字在所有模式非零（成立，同第 2 条）。**
11. **`cost_cap_margin_permille` 默认 0 在调参区间外（成立，已修）。** 调参区间 100..300 → 0..300。`sim --dump-params` 逐项检查 `tune_min ≤ default ≤ tune_max` 无违例；配置哈希不含调参区间（仍 759189668）。

**修复后重跑（全部在工作树 `D:/ustc-danmaku-econ`）：**

- `npm.cmd run build:native` → `100% tests passed out of 24`（`Total Test time (real) = 13.01 sec`）；`build/native/test_ext_econ.exe` → `test_ext_econ: 435014 checks, 0 failures`；`build/native/test_ext_params.exe` → `test_ext_params: 11991 checks, 0 failures`。
- `build/native/sim.exe --dump-params` → `config_version 6`、`config_hash 759189668`、`count 67`，无默认值越出调参区间的键。
- `bash scripts/check-golden.sh --no-build` → `== 汇总: PASS=46 FAIL=0 ==`、`ALL PASS`。
- `npm.cmd run build:wasm` 成功；`npm.cmd run test:core` → 退出码 0，`ticksCompared: 36010`、`maxFloatDelta: 0`。
- `node tests/web/ext-native-compare.mjs` → `66 checks, 0 failures`（`econ-escalation: uses=10,4,51,1 costNow=45,62,52,82 costBase=35,54,13,82 energyMaxNow=100 capNow=80`）；`ext-smoke` 133/0、`ext-edges` 42/0、`ext-patch-order` 47/0（67 键全取调参上界，原生/Wasm 同为 3830872875）、`ext-boss-persona` 28/0；`build/native/web_bridge_probe.exe` → `67 keys jointly at tune max, 0 skipped`、`PASS`；`node tests/web/patch-v7.mjs` → `{"passed":true,"checks":9}`。
- α=0 时 HEAD 与新 Wasm 逐 tick 对照（`build/verify-econ/head-vs-new.mjs`，即 `.sprint-logs/econ-check/head-vs-new.mjs` 去掉 HEAD 核心不认识的 `econ-escalation` 场景）→ 7 个场景 35259 tick、`failures: 0`，v7 每日哈希 1658368999 两版相同。
- `apps/server`：`node --test test/*.test.mjs` → `pass 86 fail 0`。
- `bash tools/train/env/build.sh` 成功；`D:/ustc-danmaku/.venv/Scripts/python.exe -B -m unittest tools.train.tests.test_danmaku_env tools.train.tests.test_patch_params` → `Ran 21 tests ... OK (skipped=4)`。
- `python -B -m pytest -q tools/balance/tests` → `4 failed, 161 passed`；4 个失败均为 `FileNotFoundError: tools/balance/runs/adapt-main/round-01/holdout.json`（工作树缺运行数据，与本改动无关）。

### 14.7 已知限制（验收后仍未处理）

- 扩展状态原始字节相对 v7 已变（第 9..11、88、89 字在所有模式非零）；只在抹去这 14 字后与 v7 相同，`EXT_STATE_VERSION` 未升。
- 封顶期间次数照样累计，扩招后价格一步跳到新封顶（§2.3 补注）；是否改语义待母代理确认（§13 补第 9 条）。
- 32 位 FNV-1a 配置哈希可被刻意碰撞；网页在线对决比较 `hashA/hashB`、图鉴回放按哈希认规则的代码未改，只能作一致性提示。
- 训练环境 `DMK_MAX_RAND_KEYS`/`DMK_MAX_OVERRIDES` 仍为 64 < 67：全表随机化或全表覆盖会被拒绝报错（不静默截断）；显式列出 ≤ 64 个键即可。
- `sim --dump-params` 的 `config_version`/`config_hash` 不区分 62 键与 67 键表；`iterate_steps` 已按“前缀关系”升级缓存表，其他读取历史 `param_table.json` 的脚本未改。
- 网页 UI 未显示有效费用与次数（解码与类型声明已就绪，属网页阶段）；`apps/web` 产物未按本轮核心重新构建单文件。
- 脚本 Boss 费用项“按能量稀缺度折算溢价”是 AI 启发式；NN Boss 在 α>0 下的行为未评估。
- 服务器 v8 部署顺序（先换 Wasm 与参数表）只写入契约，未在 VPS 演练（本任务禁止碰 VPS）。
