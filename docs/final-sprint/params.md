# 参数表、扩展配置与核心扩展说明（任务 A1）

状态说明（沿用 `AGENTS.md`）：本文描述的内容均已在 `packages/core/core/` 中**实现**，并由 `tests/test_ext_*.c` 与黄金轨迹对照**验证**（实际命令与输出见任务交付报告）。尚未实现、未验证的部分在“未覆盖”一节明确列出。接口依据是 `docs/final-sprint/CONTRACT.md` §1–§3.6。

参数表的原始数据来自 `sim --dump-params`（JSON，含默认值与默认配置哈希），表格由它生成；“影响什么”为人工依据代码逐项核对后的说明。

## 1. 参数表如何使用

```c
uint32_t demo_param_count(void);                       /* 62；经济系统 v2（分支 feat/econ-v2）起 67 */
const DemoParamInfo *demo_param_info(uint32_t index);  /* key / is_int / 硬边界 / 调参区间 */
int32_t demo_param_find(const char *key);              /* 找不到返回 -1 */
float demo_param_get(const DemoConfig *cfg, uint32_t index);
bool demo_param_set(DemoConfig *cfg, uint32_t index, float value);
float demo_param_default(uint32_t index);              /* 补充：demo_config_init 的默认值 */
bool demo_param_set_clamped(DemoConfig *cfg, uint32_t index, float value); /* 补充：强化使用 */
uint32_t demo_config_hash(const DemoConfig *cfg);
```

- **键名稳定，只追加不重排，下标即 ID。** 当前 ID 0..66，见下表（62..66 为经济系统 v2，见“经济系统 v2”小节）。
- `demo_param_set`：整数参数先四舍五入；不是有限数、超出硬边界、下标越界一律返回 `false` 且配置字节不变。
- **写入后配置仍然合法。** 硬边界按默认 960x720 场地选取，使任意取值组合都通过 `demo_config_validate`；此外每次写入还会先在副本上校验一次（配置本来合法时，写入后不合法就拒绝并保持原样），作为窄场地、不同场地比例下的兜底。测试 `test_ext_params` 对默认场地与 650x1063 窄场地各做 20000 次随机写入，配置始终合法。
- **出弹时刻表恒可排布。** 各招 `(wave_count-1) * wave_interval_sec * 60 < active_ticks` 在硬边界的最坏组合下仍成立：桃李苑 `3*0.45*60=81 < 90`，课表 `3*1.2*60=216 < 240`，金矿 `4*0.3*60=72 < 75`，淋浴 `7*0.6*60=252 < 330`。`test_ext_params` 另用“最多波次 + 最长间隔 + 最短时长”、全部取下界、全部取上界三种极端组合，对 5 个方向逐一调用手动瞄准工厂，均能成功生成计划。
- 几何是否可行（例如学生贴着 Boss 原点、金矿 `spawn_safety_radius` 范围内有学生）仍在出招时由纯 C 工厂裁决，对应统计里的 `rejected_geometry`，不是参数非法。

### 只登记手动瞄准路径读取的字段

`pattern_aim.c` 的 `pattern_aim_make_plan` / `pattern_aim_emit` 实际读取：`cost、windup_ticks、active_ticks、bullet_speed、wave_count、wave_interval_sec、manual_shots_per_wave、manual_arc_span_deg、manual_entry_inset_px、manual_density_pitch_px`，以及按招式不同的 `corridor_width`（课表、淋浴）、`lane_spread_px`（课表）、`spawn_safety_radius`（金矿）。`first_spawn_sec` 对四招恒为 0，未登记。旧自动瞄准路径独有的 `shots_per_wave`、`gap_span_deg` 手动路径不读取，**不登记**（契约示例里提到的 `gap_span_deg` 因此未登记，见偏差）。

## 2. 配置哈希

`demo_config_hash`：FNV-1a 32 位，输入是规范化的小端字节流，顺序为 `version、field_w、field_h、ext.student_policy、ext.perks_enabled、ext.reinforce_enabled、ext.perk_auto_pick_ticks、ext.reinforce_preview_ticks`，随后按表序对前 62 个参数（ID 0..61，基础流，永不改变）的当前值逐个写入；ID ≥ 62 的键只在值的位模式非零时追加“键序号 + 值”（尾部稀疏追加，契约第 10 次修订），所以这些键全为 0 时哈希与 v7 逐字节相同。尾部键默认值必须为 0 且取 0 时必须与该键出现前的构建逐位同行为。32 位 FNV-1a 只防意外不一致，不防刻意碰撞。浮点按 IEEE-754 位模式（`-0` 归一为 `+0`），整数参数按 int32，因此不依赖结构体填充和编译器；默认配置的哈希为 `759189668`（`test_ext_params` 以此作回归锚点，原生与 Wasm 必须一致；F1 把 `perk.course_tight.magnitude` 默认值 0.12 改为 0.20 之前为 `1770495432`）。

## 3. 全部参数

### 桃李苑 `ring.*`

| ID | 键 | 型 | 默认 | 硬边界 | 调参区间 | 影响什么 |
|---|---|---|---|---|---|---|
| 0 | `ring.cost` | 整 | 25 | 10..100 | 15..40 | 共享能量消耗。接受出招时一次性扣除；要求 <= energy.max（energy.max 的硬下界 100 不低于所有招式费用的硬上界，保证恒成立）。 |
| 1 | `ring.windup_ticks` | 整 | 24 | 6..120 | 12..40 | 预警时长（tick）：从接受请求到开始出弹。预警期间只显示、不生成弹。强化“提前点名”在其上乘 (1-m)，不低于 6。 |
| 2 | `ring.active_ticks` | 整 | 90 | 90..300 | 90..150 | 攻击阶段时长（tick）。所有波次的出弹时刻必须落在其内，结束后清掉本招剩余 Boss 弹。 |
| 3 | `ring.bullet_speed` | 浮 | 360 | 200..600 | 280..440 | 弹速（px/s），计划接受时锁定为 lock_speed。强化“快弹”乘 (1+m)。 |
| 4 | `ring.wave_count` | 整 | 2 | 1..4 | 1..3 | 波次数量。 |
| 5 | `ring.wave_interval_sec` | 浮 | 0.3 | 0.1..0.45 | 0.15..0.45 | 相邻波次间隔（秒）。第一波固定在攻击开始瞬间（first_spawn_sec 恒 0，未登记）。 |
| 6 | `ring.manual_shots_per_wave` | 整 | 24 | 8..48 | 16..36 | 每波弹数，在前向宽弧内均匀分布。强化“桃李满园”增加此项。 |
| 7 | `ring.manual_arc_span_deg` | 浮 | 160 | 60..175 | 120..170 | 前向宽弧总跨度（度），必须在 (0,180) 内。 |

### 选课系统 `course.*`

| ID | 键 | 型 | 默认 | 硬边界 | 调参区间 | 影响什么 |
|---|---|---|---|---|---|---|
| 8 | `course.cost` | 整 | 50 | 10..100 | 35..70 | 共享能量消耗。接受出招时一次性扣除；要求 <= energy.max（energy.max 的硬下界 100 不低于所有招式费用的硬上界，保证恒成立）。强化“调课”把它乘 (1-m) 并四舍五入，不低于硬下界 10（默认 m=0.20：50→40→32→26）。 |
| 9 | `course.windup_ticks` | 整 | 60 | 6..180 | 30..90 | 预警时长（tick）：从接受请求到开始出弹。预警期间只显示、不生成弹。强化“提前点名”在其上乘 (1-m)，不低于 6。 |
| 10 | `course.active_ticks` | 整 | 240 | 240..480 | 240..320 | 攻击阶段时长（tick）。所有波次的出弹时刻必须落在其内，结束后清掉本招剩余 Boss 弹。 |
| 11 | `course.bullet_speed` | 浮 | 210 | 120..400 | 160..280 | 弹速（px/s），计划接受时锁定为 lock_speed。强化“快弹”乘 (1+m)。 |
| 12 | `course.wave_count` | 整 | 2 | 1..4 | 1..3 | 波次数量。 |
| 13 | `course.wave_interval_sec` | 浮 | 1 | 0.3..1.2 | 0.6..1.2 | 相邻波次间隔（秒）。第一波固定在攻击开始瞬间（first_spawn_sec 恒 0，未登记）。 |
| 14 | `course.manual_shots_per_wave` | 整 | 24 | 4..60 | 16..36 | 每波弹墙总弹数，分成两组（两个被封锁的列）；校验要求 >= 2。 |
| 15 | `course.corridor_width` | 浮 | 130 | 110..240 | 110..130 | 课表通道宽度（px）。批准规则硬性下限 110（docs/demo-rules.md，同时 set_field_size 的合法性检查要求 >= 110，否则网页开局会失败）。手动路径中它只作可行性校验（要求不超过 2*half_span/3，即投影宽度的三分之一）并写入预警提示，不直接移动弹墙；真正决定可通行宽度的是 lane_spread_px，故调参区间只给 110..130，自动平衡不必搜索它。（F1 起强化“调课”不再修改它。） |
| 16 | `course.lane_spread_px` | 浮 | 140 | 40..148 | 100..148 | 每个被封锁列内弹墙半宽（px），以 960 场宽的列宽 320 为基准按场地比例缩放。越大开放通道越窄；校验要求 <= 列宽/2 - 弹半径，硬上界 148 在弹半径硬上界 12 下仍成立。 |
| 17 | `course.manual_entry_inset_px` | 浮 | 100 | 0..200 | 40..160 | 弹墙从场边向内的出生缩进（px），过短弦时自动收缩到弦长一半。 |

### 一教金矿 `mine.*`

| ID | 键 | 型 | 默认 | 硬边界 | 调参区间 | 影响什么 |
|---|---|---|---|---|---|---|
| 18 | `mine.cost` | 整 | 20 | 5..60 | 10..35 | 共享能量消耗。接受出招时一次性扣除；要求 <= energy.max（energy.max 的硬下界 100 不低于所有招式费用的硬上界，保证恒成立）。 |
| 19 | `mine.windup_ticks` | 整 | 18 | 6..120 | 10..36 | 预警时长（tick）：从接受请求到开始出弹。预警期间只显示、不生成弹。强化“提前点名”在其上乘 (1-m)，不低于 6。 |
| 20 | `mine.active_ticks` | 整 | 75 | 75..240 | 75..120 | 攻击阶段时长（tick）。所有波次的出弹时刻必须落在其内，结束后清掉本招剩余 Boss 弹。 |
| 21 | `mine.bullet_speed` | 浮 | 480 | 250..800 | 360..600 | 弹速（px/s），计划接受时锁定为 lock_speed。强化“快弹”乘 (1+m)。 |
| 22 | `mine.wave_count` | 整 | 3 | 1..5 | 2..4 | 波次数量。 |
| 23 | `mine.wave_interval_sec` | 浮 | 0.3 | 0.1..0.3 | 0.15..0.3 | 相邻波次间隔（秒）。第一波固定在攻击开始瞬间（first_spawn_sec 恒 0，未登记）。 |
| 24 | `mine.manual_shots_per_wave` | 整 | 9 | 3..24 | 5..13 | 单束扇面每波弹数。 |
| 25 | `mine.manual_arc_span_deg` | 浮 | 40 | 10..120 | 24..60 | 单束窄扇总角度（度），必须在 (0,180) 内。 |
| 26 | `mine.spawn_safety_radius` | 浮 | 120 | 20..200 | 60..150 | 出招时若存活学生离 Boss 原点比该距离更近则拒绝（记为 rejected_geometry）。 |

### 期末总评 `shower.*`

| ID | 键 | 型 | 默认 | 硬边界 | 调参区间 | 影响什么 |
|---|---|---|---|---|---|---|
| 27 | `shower.cost` | 整 | 100 | 30..100 | 60..100 | 共享能量消耗。接受出招时一次性扣除；要求 <= energy.max（energy.max 的硬下界 100 不低于所有招式费用的硬上界，保证恒成立）。 |
| 28 | `shower.windup_ticks` | 整 | 90 | 6..180 | 45..120 | 预警时长（tick）：从接受请求到开始出弹。预警期间只显示、不生成弹。强化“提前点名”在其上乘 (1-m)，不低于 6。 |
| 29 | `shower.active_ticks` | 整 | 330 | 330..600 | 330..450 | 攻击阶段时长（tick）。所有波次的出弹时刻必须落在其内，结束后清掉本招剩余 Boss 弹。 |
| 30 | `shower.bullet_speed` | 浮 | 240 | 120..500 | 180..320 | 弹速（px/s），计划接受时锁定为 lock_speed。强化“快弹”乘 (1+m)。 |
| 31 | `shower.wave_count` | 整 | 5 | 1..8 | 3..6 | 波次数量。 |
| 32 | `shower.wave_interval_sec` | 浮 | 0.4 | 0.1..0.6 | 0.2..0.6 | 相邻波次间隔（秒）。第一波固定在攻击开始瞬间（first_spawn_sec 恒 0，未登记）。 |
| 33 | `shower.corridor_width` | 浮 | 120 | 100..240 | 100..160 | 扫描雨竖向缝隙宽度（px）；手动路径要求 >= 100，并决定弹间距上限（缝隙 - 2 倍弹径）。 |
| 34 | `shower.manual_density_pitch_px` | 浮 | 51 | 30..90 | 40..70 | 期望弹间距（px），决定每波发数；实际发数在可行范围内夹紧，且 >= 2*波次数。 |
| 35 | `shower.manual_entry_inset_px` | 浮 | 100 | 0..200 | 40..160 | 弹雨从场边向内的出生缩进（px）。 |

### 全局

| ID | 键 | 型 | 默认 | 硬边界 | 调参区间 | 影响什么 |
|---|---|---|---|---|---|---|
| 36 | `boss.hp` | 整 | 6 | 1..20 | 4..10 | Boss 初始血量。强化“教学评估优秀”使其 +1。 |
| 37 | `boss.speed` | 浮 | 270 | 100..500 | 200..320 | Boss 移速（px/s）。强化“教授步伐”乘 (1+m)。 |
| 38 | `boss.hurt_invuln_ticks` | 整 | 36 | 0..180 | 18..72 | Boss 受击后的无敌时长（tick）。强化“铁饭碗”乘 (1+m)。 |
| 39 | `student.hp` | 整 | 3 | 1..10 | 2..5 | 学生血量（对下一次出生的学生生效）。 |
| 40 | `student.speed` | 浮 | 150 | 40..350 | 110..190 | 学生移速（px/s）。 |
| 41 | `student.fire_interval_ticks` | 整 | 78 | 20..300 | 50..120 | 学生开火间隔（tick）；新出生的学生先等待一个完整间隔。 |
| 42 | `student.bullet_speed` | 浮 | 260 | 100..600 | 200..320 | 学生弹速（px/s）。 |
| 43 | `energy.max` | 整 | 100 | 100..200 | 100..150 | 能量上限。强化“扩招”使其 +m。 |
| 44 | `energy.start` | 整 | 60 | 0..100 | 30..100 | 开局能量；<= energy.max（硬上界 100 与 energy.max 硬下界 100 保证恒成立）。 |
| 45 | `energy.regen_per_sec` | 浮 | 10 | 2..40 | 6..16 | 能量回复速率（点/秒）。强化“加课”乘 (1+m)。 |
| 46 | `boss_bullet.radius` | 浮 | 6 | 3..12 | 4..8 | Boss 弹半径（px），同时影响课表弹墙上限与淋浴弹间距。 |

### 强化与 AI 难度

| ID | 键 | 型 | 默认 | 硬边界 | 调参区间 | 影响什么 |
|---|---|---|---|---|---|---|
| 47 | `perk.energy_regen.magnitude` | 浮 | 0.2 | 0..1 | 0.1..0.4 | 强化幅度 m。加课：能量回复 x(1+m)。 |
| 48 | `perk.energy_max.magnitude` | 浮 | 20 | 0..60 | 10..40 | 强化幅度 m。扩招：能量上限 +m 并立即回复 m 点。 |
| 49 | `perk.boss_heal.magnitude` | 浮 | 1 | 0..6 | 1..3 | 强化幅度 m。教学评估优秀：Boss 血量上限 +1 并回复 m 点血。 |
| 50 | `perk.quick_windup.magnitude` | 浮 | 0.15 | 0..0.5 | 0.05..0.3 | 强化幅度 m。提前点名：四招预警时长 x(1-m)，不低于 6 tick。 |
| 51 | `perk.ring_density.magnitude` | 浮 | 4 | 0..12 | 2..8 | 强化幅度 m。桃李满园：桃李苑每波发数 +m。 |
| 52 | `perk.course_tight.magnitude` | 浮 | 0.2 | 0..0.5 | 0.1..0.3 | 强化幅度 m。调课：课表费用 `course.cost` x(1-m)，四舍五入，不低于其硬下界 10（F1 改定语义，见下文）。 |
| 53 | `perk.mine_wave.magnitude` | 浮 | 1 | 0..3 | 0..2 | 强化幅度 m。深挖：金矿波数 +m。 |
| 54 | `perk.shower_wave.magnitude` | 浮 | 1 | 0..3 | 0..2 | 强化幅度 m。加时：淋浴波数 +m。 |
| 55 | `perk.bullet_speed.magnitude` | 浮 | 0.1 | 0..0.5 | 0.05..0.2 | 强化幅度 m。快弹：四招弹速 x(1+m)。 |
| 56 | `perk.boss_speed.magnitude` | 浮 | 0.1 | 0..0.5 | 0.05..0.2 | 强化幅度 m。教授步伐：Boss 移速 x(1+m)。 |
| 57 | `perk.boss_invuln.magnitude` | 浮 | 0.4 | 0..2 | 0.1..0.8 | 强化幅度 m。铁饭碗：Boss 受击无敌时长 x(1+m)。 |
| 58 | `perk.kill_refund.magnitude` | 浮 | 4 | 0..20 | 1..8 | 强化幅度 m。挂科返点：每击倒一名学生返还 m x 等级 点能量。 |
| 59 | `perk.first_wave` | 整 | 1 | 1..10 | 1..3 | 清完第几波后首次公开强化（perks_enabled 时生效）。 |
| 60 | `perk.every_waves` | 整 | 2 | 1..6 | 1..4 | 之后每清几波公开一次强化。 |
| 61 | `student.nn_mix_permille` | 整 | 0 | 0..1000 | 0..1000 | 学生神经网络策略下每次决策使用 NN 的概率（千分比，其余走脚本）。0 = 全脚本；A2 之前恒走脚本。 |

### 经济系统 v2 `econ.*`（技能递增费，`docs/final-sprint/economy-v2-spec.md`；默认全 0 = 关闭）

| ID | 键 | 型 | 默认 | 硬边界 | 调参区间 | 影响什么 |
|---|---|---|---|---|---|---|
| 62 | `econ.ring.escalation_permille` | 整 | 0 | 0..1000 | 0..150 | 桃李苑递增系数 a（‰）：本局每被接受一次，后续费用 += 基础费 × a/1000（向下取整），受封顶限制。0 = 不涨价。 |
| 63 | `econ.course.escalation_permille` | 整 | 0 | 0..1000 | 0..150 | 课表递增系数，同上。递增按调课后的基础费计算。 |
| 64 | `econ.mine.escalation_permille` | 整 | 0 | 0..1000 | 0..150 | 金矿递增系数，同上。 |
| 65 | `econ.shower.escalation_permille` | 整 | 0 | 0..1000 | 0..150 | 淋浴递增系数，同上。v7 下淋浴基础费 82 高于 E=100、r≥180 时的封顶，只有扩招抬高上限后才会涨。 |
| 66 | `econ.cost_cap_margin_permille` | 整 | 0 | 0..700 | 0..300 | 封顶余量 r（‰）：有效费用不超过 `max(基础费, 上限 − ⌊上限×r/1000⌋)`。0 = 封顶即当前上限。调参区间下界取 0 以便搜索能表达 v7 基线。只在某招 a>0 时起作用。 |

使用次数在封顶期间照样累计，因此扩招抬高封顶后价格会一步跳到新封顶（例：v7 淋浴 82、E=100、r=200、a=50‰，用 10 次后选扩招 m=32，价格 82 → 106）。仍满足“选扩招前付得起 ⇒ 选后付得起”，涨幅 ≤ m。


## 4. 扩展配置字段（`DemoConfig.ext`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `student_policy` | 0 | 0 = 脚本，1 = NN。**A2 之前恒走脚本**，字段只被校验与哈希。 |
| `student_nn_mix_permille` | 0 | 参数 `student.nn_mix_permille`。 |
| `perks_enabled` | 0 | 0/1，强化总开关。 |
| `perk_first_wave` / `perk_every_waves` | 1 / 2 | 参数 `perk.first_wave`、`perk.every_waves`。 |
| `perk_auto_pick_ticks` | 600 | 公开后超过这么多 tick 自动选第 1 项。未登记进参数表（契约未列）。 |
| `reinforce_enabled` | 0 | 0/1，对决增援开关。 |
| `reinforce_preview_ticks` | 120 | 增援公开预告时长。未登记进参数表（契约未列）。 |
| `perk_magnitude[12]` | 见契约 §3.4 | 参数 `perk.<key>.magnitude`。 |

`demo_config_validate` 追加了对这些字段的范围检查（策略取值、千分比 0..1000、开关 0/1、开启后的节奏为正、幅度有限且非负）；默认与全零的扩展字段都通过。

## 5. 强化（`core/perks.c`）

- 公开：清波进入出生预告后，若 `waves_cleared >= first_wave` 且 `(waves_cleared - first_wave) % every_waves == 0`，用独立流 `world->ext.perk_rng`（`rng_seed(seed, 4)`）从候选池里不放回抽至多 3 个。候选池（F1）= 等级未满、且 `perks_would_change` 为真的强化：在配置副本上试应用该强化的配置效果，逐个比较参数表全部字段（62 个；经济系统 v2 起 67 个，`econ.*` 不被任何强化改动），至少一项改变才算；扩招的回能与评估优秀的回血取决于选择那一刻的能量/血量（最长 600 tick 之后），按潜在量 `round(m) > 0` 计；挂科返点比较 `round(m x (等级+1))` 与 `round(m x 等级)`。试应用是纯函数，不推进任何 RNG，候选池只由种子与已选历史决定，确定性不变。例如 `mine.wave_count` 已到硬上界 5 时深挖、`course.cost` 已到硬下界 10 时调课、四招预警都已是 6 tick 时提前点名不进入候选池。可选不足 3 个时只公开实际数量（`perk_offer_count` < 3，其余位为 -1，扩展状态缓冲里即 `0xFFFFFFFF`）；0 个则不公开、不阻塞出生（与关闭强化的同种子对局逐字节一致，有测试）。
- 阻塞：有未选强化时下一波不出生（`evaluate_outcome` 的出生检查多一个 `!perks_offer_pending`）。
- 选择：`DemoExtInput.perk_choice` 1..3 作为输入在 tick 开头处理；无公开项或该位为空则无效。超时（`perk_auto_pick_ticks`，从公开后的第一个 tick 开始倒数，恰好该数目的 tick 之后）自动选第 1 项。
- 出生延迟：选定时若 `tick + 1 >= wave_spawn_tick`（已过或恰到原出生时刻），改为 `wave_spawn_tick = tick + 1 + 60`，即选择后再过 60 个 tick 出生；尚未到点则保持原时刻。
- 应用：每次选择令等级 +1（上限 3，满级不再公开）并**应用一次**效果；`kill_refund` 在每次击倒时返还 `round(m x 等级)` 点能量（不超过上限）。所有数值改动都经 `demo_param_set_clamped` 夹到参数表硬边界并保证配置合法；若配置里的当前值本来就越过硬边界（例如测试夹具给 Boss 十万血），“抬高”类强化不会反向把它压低。
- 已锁定的攻击计划拷贝了自己的几何与弹速，强化只改 `world->cfg`，不影响正在进行的计划（有测试）。

### `course_tight`（调课）语义改定（F1，2026-12-09 母代理拍板）

原契约写“课表通道宽度 x(1-m)”。A1 的实现（收窄 `corridor_width` 并把 `lane_spread_px` 向列内上限推）在 960 宽场地上一次选择只能把弹墙半宽从 140 推到 148，开放通道约收窄 4%，之后再选几乎无变化，玩家感知不到。母代理据此改定：**课表费用 x(1-m)，四舍五入，不低于参数表 `course.cost` 的硬下界 10**；默认 m 改为 0.20（调参区间 0.10..0.30，硬区间 0..0.5 不变），默认配置下 50→40→32→26，每一级都有实际效果；与场地尺寸无关。原先修改 `corridor_width` / `lane_spread_px` 的代码已删除，两者不再被任何强化修改。id 与 key 不变。`test_ext_perks`（含四舍五入与硬下界的逐例检查）与 `test_ext_edges`（8 种场地尺寸）覆盖该语义。

## 6. 对决增援（`core/reinforce.c`）

按契约 §3.5 实现。补充的具体约定：

- 入队发生在 tick 开头（`DemoExtInput.reinforce_add`，单 tick 上限 8，队列上限 32，`reinforce_enabled` 为 0 时忽略）。
- 处理发生在 tick 末尾、碰撞与击倒之后，且仅在波次 **进行中**（`wave_phase == ACTIVE`）且这一 tick 没有清波时。清波的 tick 执行 `begin_wave_preview`，其中取消进行中的增援预告、队列保留。
- 开始预告：槽位为 `student_count`（< 8 时追加），否则第一个已倒下的槽位；点位沿用出生预告规则（先配置的出生点、再 8x6 网格，要求离 Boss 至少 `学生半径 + Boss 半径 + 60`，离每个存活学生至少 `2 x 学生半径 + 20`），确定性、不抽 RNG。没有空槽位或没有安全点就等待，下一 tick 重试。
- 预告期间不出生；`wave_spawn` 同一计数约定：`reinforce_spawn_tick = 开始预告的 tick + 1 + reinforce_preview_ticks`，当 `tick + 1 >= reinforce_spawn_tick` 的那个 tick 末尾出生。
- 出生：`world_initialize_student`（新 ID、`students_deployed++`、先等待一个完整射击间隔），追加槽位时 `student_count++`，队列减 1。
- 增援学生是真实学生：不击倒它就不能清波；下一波人数规则（`student_count 配置 + 已清波数`）不受增援影响。

## 7. 对局统计（`core/run_stats.c`）

`world->ext.stats`（`DemoRunStats`）在每个有效 tick 末尾由事件缓冲累加，不参与任何规则判定、不读 RNG；终局后不再累加。

- 每招 `DemoPatternStats`：前 8 个字按契约 §4.3 顺序为 `accepted、rejected_no_energy、rejected_busy、rejected_geometry、bullets、hits、kills、energy_spent`；契约里的“保留”字中第一个被用作 `rejected_no_target`（没有存活学生，例如出生预告阶段出招），其余三个保留为 0。`rejected_geometry` 指原因为 NONE 的拒绝（几何不可行）。`energy_spent` 取自 `WINDUP_START` 事件的实际扣除量，`bullets` 取自 `WAVE_SPAWN` 的实际生成数，`hits/kills` 按弹的来源招式记。
- 全局：`move_ticks`（有移动输入的 tick 数）、`energy_full_idle_ticks`（tick 末尾能量已满且无招式在进行）、`boss_hits_taken`、`nearest_samples`（有存活学生的 tick 数）、`first_boss_hit_tick`（无则 -1）、`last_knockdown_tick`（学生最后一次被击倒，无则 -1）。
- 两个浮点量 `boss_distance`（Boss 累计位移）与 `nearest_dist_sum`（每 tick 最近学生距离之和）内部用 `double` 累加，避免数万 tick 后 float 丢精度；扩展状态缓冲导出时再转 f32。

## 8. `world_step_ex` 与学生覆盖

`world_step(w, in)` 即 `world_step_ex(w, in, NULL, NULL)`。步进顺序里新增的只有：tick 开头处理 `DemoExtInput`；决策处按 `DemoStudentOverride.mask` 直接采用外部动作（每 tick，不看 6 tick 决策周期，不调用脚本、不消耗任何 RNG，非有限的移动量按“不移动”处理，mask 中超出学生数的位被忽略）；`evaluate_outcome` 的无尽分支增加增援与强化的调用；tick 末尾累加统计。学生 NN 的挂接点在 `world.c` 的 `student_decide`（标记 `A2_STUDENT_NN_HOOK`），目前只走脚本。

默认路径保证：扩展开关全 0 且不传扩展输入时，不抽取 `world/bot/explore` 任何 RNG，不改变既有计算顺序；`.sprint-logs/check-golden.sh` 对 12 份 `sim` 输出与 10 份原生快照轨迹逐字节核对。

## 9. 未覆盖与已知局限

- `student_policy` / `student_nn_mix_permille` 目前只被校验、哈希与登记，真正的 NN 决策与 `bot_rng` 抽取待 A2 在挂接点实现。
- 参数表只覆盖手动瞄准路径；通过 `sim` 的旧自动脚本（`attack_requested` 不带 `manual_aim`）出招时，`manual_*` 字段不起作用，其余全局字段起作用。
- 强化只在无尽模式的出生预告中公开（历史有限局不触发）。
- 窄场地（场宽 < 960）上硬边界不保证对每个键的每个取值都可写入：由写入前的副本校验兜底，拒绝时返回 `false`。
- **补丁的应用顺序（给 A3/服务器/自动平衡）：** 参数值一律是 960x720 参考场地上的数值。必须先在 `demo_config_init` 得到的默认配置上写参数，再调用 `demo_config_set_field_size` 缩放到窗口场地（它会把 `lane_spread_px`、淋浴弹数等按场宽缩放）。反过来先缩放再写，窄场地上 `course.lane_spread_px` 的调参上界 148 会被拒绝。验证代理的 `test_ext_edges` 对每个键的调参区间两端、8 种场地尺寸（含 650x1063、1280x540、1920x1080）逐一验证“先写后缩放”恒成功。`course.corridor_width` 因 `set_field_size` 的合法性检查要求 >= 110（批准规则的硬下限）且不得超过窗口投影宽度的三分之一，调参区间收窄为 110..130。360x640、3000x300 这类极端比例连默认配置也无法缩放，不属于参数问题。
- 文档里“16 个共享 C/AI 源文件”的旧表述（`AGENTS.md`、`docs/*.md`）因所有权限制未更新，实际现为 20 个（新增 `core/param_table.c`、`core/perks.c`、`core/reinforce.c`、`core/run_stats.c`）；A2 增加 `ai/` 文件时需再次同步断言。
