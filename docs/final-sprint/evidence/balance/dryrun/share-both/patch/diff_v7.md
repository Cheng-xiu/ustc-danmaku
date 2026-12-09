# 【演练】教学改革第 1 版 参数对照（v7）

数值为 960×720 参考场地上的值。“上一版”= v6（cfg6 默认规则）。

| 键 | 中文 | 默认 | 上一版 | 本版 | 变化 |
|---|---|---|---|---|---|
| `ring.cost` | 桃李苑费用 | 25 | 25 | 31 | 是 |
| `ring.windup_ticks` | 桃李苑预警时长 | 24 | 24 | 32 | 是 |
| `ring.bullet_speed` | 桃李苑弹速 | 360 | 360 | 330 | 是 |
| `ring.manual_shots_per_wave` | 桃李苑每波弹数 | 24 | 24 | 27 | 是 |
| `course.cost` | 课表费用 | 50 | 50 | 42 | 是 |
| `course.windup_ticks` | 课表预警时长 | 60 | 60 | 39 | 是 |
| `course.bullet_speed` | 课表弹速 | 210 | 210 | 230 | 是 |
| `course.wave_count` | 课表波数 | 2 | 2 | 3 | 是 |
| `course.manual_shots_per_wave` | 课表每波弹数 | 24 | 24 | 17 | 是 |
| `mine.cost` | 金矿费用 | 20 | 20 | 23 | 是 |
| `mine.windup_ticks` | 金矿预警时长 | 18 | 18 | 13 | 是 |
| `mine.bullet_speed` | 金矿弹速 | 480 | 480 | 600 | 是 |
| `mine.wave_count` | 金矿波数 | 3 | 3 | 2 | 是 |
| `mine.manual_shots_per_wave` | 金矿每波弹数 | 9 | 9 | 5 | 是 |
| `mine.manual_arc_span_deg` | 金矿扇面角度 | 40 | 40 | 35 | 是 |
| `mine.spawn_safety_radius` | 金矿安全半径 | 120 | 120 | 79 | 是 |
| `shower.cost` | 淋浴费用 | 100 | 100 | 83 | 是 |
| `shower.bullet_speed` | 淋浴弹速 | 240 | 240 | 270 | 是 |
| `shower.wave_count` | 淋浴波数 | 5 | 5 | 4 | 是 |
| `shower.manual_density_pitch_px` | 淋浴弹间距 | 51 | 51 | 40 | 是 |
| `perk.energy_regen.magnitude` | 强化「加课」幅度 | 0.2 | 0.2 | 0.28 | 是 |
| `perk.energy_max.magnitude` | 强化「扩招」幅度 | 20 | 20 | 13 | 是 |
| `perk.quick_windup.magnitude` | 强化「提前点名」幅度 | 0.15 | 0.15 | 0.08 | 是 |
| `perk.ring_density.magnitude` | 强化「桃李满园」幅度 | 4 | 4 | 5 | 是 |
| `perk.course_tight.magnitude` | 强化「调课」幅度 | 0.2 | 0.2 | 0.24 | 是 |
| `perk.bullet_speed.magnitude` | 强化「快弹」幅度 | 0.1 | 0.1 | 0.13 | 是 |
| `perk.boss_invuln.magnitude` | 强化「铁饭碗」幅度 | 0.4 | 0.4 | 0.31 | 是 |
| `perk.kill_refund.magnitude` | 强化「挂科返点」幅度 | 4 | 4 | 1.5 | 是 |

## 目标函数（留出种子，越小越好）

| 项 | 改前 | 改后 | 差值 95% 区间 |
|---|---|---|---|
| total | 0.9229 | 0.2706 | [-0.7321, -0.4684] |
| share | 0.5966 | 0.0277 | [-0.5879, -0.5464] |
| efficiency_cv | 0.4707 | 0.2686 | [-0.3480, -0.1597] |
| difficulty | 0.0909 | 0.0000 | [-0.1042, 0.1141] |
| reg_l1 | 0.0000 | 0.2172 | [0.2172, 0.2172] |
| human | 0.0000 | 0.0000 | [0.0000, 0.0000] |

数据来源：AI 虚拟玩家对局（不是真人数据）。证据：`evidence_v7.json`。
