# 【演练】教学改革第 1 版 参数对照（v7）

数值为 960×720 参考场地上的值。“上一版”= v6（cfg6 默认规则）。

| 键 | 中文 | 默认 | 上一版 | 本版 | 变化 |
|---|---|---|---|---|---|
| `ring.windup_ticks` | 桃李苑预警时长 | 24 | 24 | 18 | 是 |
| `ring.bullet_speed` | 桃李苑弹速 | 360 | 360 | 310 | 是 |
| `ring.wave_count` | 桃李苑波数 | 2 | 2 | 3 | 是 |
| `ring.manual_shots_per_wave` | 桃李苑每波弹数 | 24 | 24 | 31 | 是 |
| `ring.manual_arc_span_deg` | 桃李苑扇面角度 | 160 | 160 | 148 | 是 |
| `course.cost` | 课表费用 | 50 | 50 | 55 | 是 |
| `course.bullet_speed` | 课表弹速 | 210 | 210 | 200 | 是 |
| `course.wave_count` | 课表波数 | 2 | 2 | 3 | 是 |
| `course.manual_shots_per_wave` | 课表每波弹数 | 24 | 24 | 21 | 是 |
| `course.lane_spread_px` | 课表弹墙半宽 | 140 | 140 | 131 | 是 |
| `mine.cost` | 金矿费用 | 20 | 20 | 10 | 是 |
| `mine.windup_ticks` | 金矿预警时长 | 18 | 18 | 11 | 是 |
| `mine.bullet_speed` | 金矿弹速 | 480 | 480 | 510 | 是 |
| `mine.manual_shots_per_wave` | 金矿每波弹数 | 9 | 9 | 6 | 是 |
| `mine.manual_arc_span_deg` | 金矿扇面角度 | 40 | 40 | 50 | 是 |
| `mine.spawn_safety_radius` | 金矿安全半径 | 120 | 120 | 107 | 是 |
| `shower.cost` | 淋浴费用 | 100 | 100 | 96 | 是 |
| `shower.windup_ticks` | 淋浴预警时长 | 90 | 90 | 96 | 是 |
| `shower.bullet_speed` | 淋浴弹速 | 240 | 240 | 250 | 是 |
| `shower.wave_count` | 淋浴波数 | 5 | 5 | 4 | 是 |
| `shower.manual_density_pitch_px` | 淋浴弹间距 | 51 | 51 | 41 | 是 |
| `perk.energy_regen.magnitude` | 强化「加课」幅度 | 0.2 | 0.2 | 0.29 | 是 |
| `perk.ring_density.magnitude` | 强化「桃李满园」幅度 | 4 | 4 | 5 | 是 |
| `perk.course_tight.magnitude` | 强化「调课」幅度 | 0.2 | 0.2 | 0.16 | 是 |
| `perk.boss_speed.magnitude` | 强化「教授步伐」幅度 | 0.1 | 0.1 | 0.05 | 是 |
| `perk.boss_invuln.magnitude` | 强化「铁饭碗」幅度 | 0.4 | 0.4 | 0.5 | 是 |
| `perk.kill_refund.magnitude` | 强化「挂科返点」幅度 | 4 | 4 | 2 | 是 |

## 目标函数（留出种子，越小越好）

| 项 | 改前 | 改后 | 差值 95% 区间 |
|---|---|---|---|
| total | 0.8618 | 0.2212 | [-0.7321, -0.6082] |
| share | 0.5355 | 0.0000 | [-0.5563, -0.5101] |
| efficiency_cv | 0.4707 | 0.2635 | [-0.3557, -0.1698] |
| difficulty | 0.0909 | 0.0000 | [-0.1042, -0.0826] |
| reg_l1 | 0.0000 | 0.1789 | [0.1789, 0.1789] |
| human | 0.0000 | 0.0000 | [0.0000, 0.0000] |

数据来源：AI 虚拟玩家对局（不是真人数据）。证据：`evidence_v7.json`。
