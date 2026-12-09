# 教学改革第 3 版 参数对照（v9）

数值为 960×720 参考场地上的值。“上一版”= v8（教学改革第 2 版）。

| 键 | 中文 | 默认 | 上一版 | 本版 | 变化 |
|---|---|---|---|---|---|
| `ring.cost` | 桃李苑费用 | 25 | 32 | 30 | 是 |
| `ring.windup_ticks` | 桃李苑预警时长 | 24 | 38 | 38 |  |
| `ring.bullet_speed` | 桃李苑弹速 | 360 | 390 | 360 | 是 |
| `ring.wave_count` | 桃李苑波数 | 2 | 3 | 3 |  |
| `ring.manual_shots_per_wave` | 桃李苑每波弹数 | 24 | 27 | 29 | 是 |
| `ring.manual_arc_span_deg` | 桃李苑扇面角度 | 160 | 163 | 169 | 是 |
| `course.cost` | 课表费用 | 50 | 54 | 49 | 是 |
| `course.windup_ticks` | 课表预警时长 | 60 | 90 | 90 |  |
| `course.bullet_speed` | 课表弹速 | 210 | 192 | 165 | 是 |
| `course.manual_shots_per_wave` | 课表每波弹数 | 24 | 21 | 21 |  |
| `course.lane_spread_px` | 课表弹墙半宽 | 140 | 129 | 141 | 是 |
| `mine.cost` | 金矿费用 | 20 | 11 | 12 | 是 |
| `mine.windup_ticks` | 金矿预警时长 | 18 | 13 | 10 | 是 |
| `mine.bullet_speed` | 金矿弹速 | 480 | 370 | 388 | 是 |
| `mine.wave_count` | 金矿波数 | 3 | 4 | 4 |  |
| `mine.manual_shots_per_wave` | 金矿每波弹数 | 9 | 13 | 12 | 是 |
| `mine.manual_arc_span_deg` | 金矿扇面角度 | 40 | 55 | 57 | 是 |
| `mine.spawn_safety_radius` | 金矿安全半径 | 120 | 144 | 136 | 是 |
| `shower.cost` | 淋浴费用 | 100 | 82 | 92 | 是 |
| `shower.windup_ticks` | 淋浴预警时长 | 90 | 115 | 115 |  |
| `shower.bullet_speed` | 淋浴弹速 | 240 | 234 | 200 | 是 |
| `shower.wave_count` | 淋浴波数 | 5 | 4 | 4 |  |
| `shower.corridor_width` | 淋浴通道宽度 | 120 | 155 | 155 |  |
| `shower.manual_density_pitch_px` | 淋浴弹间距 | 51 | 53 | 53 |  |
| `perk.energy_regen.magnitude` | 强化「加课」幅度 | 0.2 | 0.13 | 0.13 |  |
| `perk.energy_max.magnitude` | 强化「扩招」幅度 | 20 | 33 | 26 | 是 |
| `perk.boss_heal.magnitude` | 强化「教学评估优秀」幅度 | 1 | 2 | 2 |  |
| `perk.quick_windup.magnitude` | 强化「提前点名」幅度 | 0.15 | 0.14 | 0.16 | 是 |
| `perk.course_tight.magnitude` | 强化「调课」幅度 | 0.2 | 0.109 | 0.109 |  |
| `perk.shower_wave.magnitude` | 强化「加时」幅度 | 1 | 2 | 2 |  |
| `perk.bullet_speed.magnitude` | 强化「快弹」幅度 | 0.1 | 0.08 | 0.099 | 是 |
| `perk.boss_speed.magnitude` | 强化「教授步伐」幅度 | 0.1 | 0.1 | 0.109 | 是 |
| `perk.boss_invuln.magnitude` | 强化「铁饭碗」幅度 | 0.4 | 0.11 | 0.16 | 是 |
| `perk.kill_refund.magnitude` | 强化「挂科返点」幅度 | 4 | 1 | 2 | 是 |

## 目标函数（留出种子，越小越好）

| 项 | 改前 | 改后 | 差值 95% 区间 |
|---|---|---|---|
| total | 0.4636 | 0.2340 | [-0.2568, -0.1876] |
| share | 0.1719 | 0.1093 | [-0.0673, -0.0571] |
| efficiency_cv | 0.2759 | 0.1576 | [-0.1324, -0.1005] |
| difficulty | 0.1538 | 0.0091 | [-0.1699, -0.1037] |
| reg_l1 | 0.0000 | 0.1834 | [0.1834, 0.1834] |
| human | 0.0000 | 0.0000 | [0.0000, 0.0000] |

数据来源：AI 虚拟玩家对局（不是真人数据）。证据：`evidence_v9.json`。
