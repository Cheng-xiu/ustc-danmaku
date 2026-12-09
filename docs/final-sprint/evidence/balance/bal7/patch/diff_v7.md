# 教学改革第 1 版 参数对照（v7）

数值为 960×720 参考场地上的值。“上一版”= v6（cfg6 默认规则）。

| 键 | 中文 | 默认 | 上一版 | 本版 | 变化 |
|---|---|---|---|---|---|
| `ring.cost` | 桃李苑费用 | 25 | 25 | 35 | 是 |
| `ring.windup_ticks` | 桃李苑预警时长 | 24 | 24 | 40 | 是 |
| `ring.bullet_speed` | 桃李苑弹速 | 360 | 360 | 390 | 是 |
| `ring.wave_count` | 桃李苑波数 | 2 | 2 | 3 | 是 |
| `ring.manual_shots_per_wave` | 桃李苑每波弹数 | 24 | 24 | 27 | 是 |
| `course.cost` | 课表费用 | 50 | 50 | 54 | 是 |
| `course.windup_ticks` | 课表预警时长 | 60 | 60 | 90 | 是 |
| `course.bullet_speed` | 课表弹速 | 210 | 210 | 200 | 是 |
| `course.manual_shots_per_wave` | 课表每波弹数 | 24 | 24 | 21 | 是 |
| `course.lane_spread_px` | 课表弹墙半宽 | 140 | 140 | 133 | 是 |
| `mine.cost` | 金矿费用 | 20 | 20 | 13 | 是 |
| `mine.windup_ticks` | 金矿预警时长 | 18 | 18 | 12 | 是 |
| `mine.bullet_speed` | 金矿弹速 | 480 | 480 | 400 | 是 |
| `mine.wave_count` | 金矿波数 | 3 | 3 | 4 | 是 |
| `mine.manual_shots_per_wave` | 金矿每波弹数 | 9 | 9 | 12 | 是 |
| `mine.manual_arc_span_deg` | 金矿扇面角度 | 40 | 40 | 57 | 是 |
| `mine.spawn_safety_radius` | 金矿安全半径 | 120 | 120 | 150 | 是 |
| `shower.cost` | 淋浴费用 | 100 | 100 | 82 | 是 |
| `shower.windup_ticks` | 淋浴预警时长 | 90 | 90 | 120 | 是 |
| `shower.wave_count` | 淋浴波数 | 5 | 5 | 4 | 是 |
| `shower.corridor_width` | 淋浴通道宽度 | 120 | 120 | 155 | 是 |
| `perk.energy_regen.magnitude` | 强化「加课」幅度 | 0.2 | 0.2 | 0.17 | 是 |
| `perk.energy_max.magnitude` | 强化「扩招」幅度 | 20 | 20 | 32 | 是 |
| `perk.boss_heal.magnitude` | 强化「教学评估优秀」幅度 | 1 | 1 | 2 | 是 |
| `perk.quick_windup.magnitude` | 强化「提前点名」幅度 | 0.15 | 0.15 | 0.2 | 是 |
| `perk.course_tight.magnitude` | 强化「调课」幅度 | 0.2 | 0.2 | 0.12 | 是 |
| `perk.shower_wave.magnitude` | 强化「加时」幅度 | 1 | 1 | 2 | 是 |
| `perk.bullet_speed.magnitude` | 强化「快弹」幅度 | 0.1 | 0.1 | 0.07 | 是 |
| `perk.boss_invuln.magnitude` | 强化「铁饭碗」幅度 | 0.4 | 0.4 | 0.14 | 是 |
| `perk.kill_refund.magnitude` | 强化「挂科返点」幅度 | 4 | 4 | 1 | 是 |

## 目标函数（留出种子，越小越好）

| 项 | 改前 | 改后 | 差值 95% 区间 |
|---|---|---|---|
| total | 0.6199 | 0.3568 | [-0.2752, -0.2499] |
| share | 0.3420 | 0.1358 | [-0.2120, -0.1994] |
| efficiency_cv | 0.5557 | 0.1664 | [-0.4096, -0.3683] |
| difficulty | 0.0000 | 0.0000 | [0.0000, 0.0000] |
| reg_l1 | 0.0000 | 0.2755 | [0.2755, 0.2755] |
| human | 0.0000 | 0.0000 | [0.0000, 0.0000] |

数据来源：AI 虚拟玩家对局（不是真人数据）。证据：`evidence_v7.json`。
