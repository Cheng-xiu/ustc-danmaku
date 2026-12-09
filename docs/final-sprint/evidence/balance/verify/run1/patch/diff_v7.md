# 【演练】教学改革第 1 版 参数对照（v7）

数值为 960×720 参考场地上的值。“上一版”= v6（cfg6 默认规则）。

| 键 | 中文 | 默认 | 上一版 | 本版 | 变化 |
|---|---|---|---|---|---|
| `ring.cost` | 桃李苑费用 | 25 | 25 | 17 | 是 |
| `ring.windup_ticks` | 桃李苑预警时长 | 24 | 24 | 16 | 是 |
| `ring.bullet_speed` | 桃李苑弹速 | 360 | 360 | 410 | 是 |
| `ring.manual_arc_span_deg` | 桃李苑扇面角度 | 160 | 160 | 167 | 是 |
| `course.bullet_speed` | 课表弹速 | 210 | 210 | 190 | 是 |
| `course.manual_shots_per_wave` | 课表每波弹数 | 24 | 24 | 22 | 是 |
| `course.lane_spread_px` | 课表弹墙半宽 | 140 | 140 | 146 | 是 |
| `mine.cost` | 金矿费用 | 20 | 20 | 14 | 是 |
| `mine.windup_ticks` | 金矿预警时长 | 18 | 18 | 10 | 是 |
| `mine.bullet_speed` | 金矿弹速 | 480 | 480 | 530 | 是 |
| `mine.wave_count` | 金矿波数 | 3 | 3 | 2 | 是 |
| `mine.manual_arc_span_deg` | 金矿扇面角度 | 40 | 40 | 33 | 是 |
| `mine.spawn_safety_radius` | 金矿安全半径 | 120 | 120 | 134 | 是 |
| `shower.windup_ticks` | 淋浴预警时长 | 90 | 90 | 46 | 是 |
| `shower.bullet_speed` | 淋浴弹速 | 240 | 240 | 190 | 是 |
| `shower.wave_count` | 淋浴波数 | 5 | 5 | 6 | 是 |
| `shower.manual_density_pitch_px` | 淋浴弹间距 | 51 | 51 | 63 | 是 |
| `perk.energy_regen.magnitude` | 强化「加课」幅度 | 0.2 | 0.2 | 0.1 | 是 |
| `perk.energy_max.magnitude` | 强化「扩招」幅度 | 20 | 20 | 24 | 是 |
| `perk.course_tight.magnitude` | 强化「调课」幅度 | 0.2 | 0.2 | 0.27 | 是 |
| `perk.shower_wave.magnitude` | 强化「加时」幅度 | 1 | 1 | 0 | 是 |
| `perk.bullet_speed.magnitude` | 强化「快弹」幅度 | 0.1 | 0.1 | 0.13 | 是 |
| `perk.boss_speed.magnitude` | 强化「教授步伐」幅度 | 0.1 | 0.1 | 0.13 | 是 |
| `perk.boss_invuln.magnitude` | 强化「铁饭碗」幅度 | 0.4 | 0.4 | 0.23 | 是 |
| `perk.kill_refund.magnitude` | 强化「挂科返点」幅度 | 4 | 4 | 3.5 | 是 |

## 目标函数（留出种子，越小越好）

| 项 | 改前 | 改后 | 差值 95% 区间 |
|---|---|---|---|
| total | 0.9136 | 0.4202 | [-0.5776, -0.4352] |
| share | 0.5263 | 0.1417 | [-0.4233, -0.3559] |
| efficiency_cv | 0.5928 | 0.1408 | [-0.6191, -0.3454] |
| difficulty | 0.0909 | 0.1167 | [-0.0159, 0.0508] |
| reg_l1 | 0.0000 | 0.1828 | [0.1828, 0.1828] |
| human | 0.0000 | 0.0000 | [0.0000, 0.0000] |

数据来源：AI 虚拟玩家对局（不是真人数据）。证据：`evidence_v7.json`。
