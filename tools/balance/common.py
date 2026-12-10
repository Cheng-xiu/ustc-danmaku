"""自动平衡工具的公共部分：路径、招式常量、中文名、JSON 读写。

数据口径：本目录所有评估数字都来自 danmaku_eval 的 AI 虚拟玩家对局（脚本或模型），不是真人数据；
只有“人类项”读取的第三环人类选招占比是真人数据，且单独标注。
"""
from __future__ import annotations

import hashlib
import json
import os
from typing import Any

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

PATTERNS = ("ring", "course", "mine", "shower")
PATTERN_ZH = {"ring": "桃李苑", "course": "课表", "mine": "金矿", "shower": "淋浴"}
PATTERN_FULL_ZH = {
    "ring": "桃李苑·绿色圆圈好辣",
    "course": "选课系统·课表华容道",
    "mine": "一教金矿·绩点淘金",
    "shower": "期末总评·绩点淋浴",
}

FIELD_ZH = {
    "cost": "费用",
    "windup_ticks": "预警时长",
    "active_ticks": "攻击时长",
    "bullet_speed": "弹速",
    "wave_count": "波数",
    "wave_interval_sec": "波间隔",
    "manual_shots_per_wave": "每波弹数",
    "manual_arc_span_deg": "扇面角度",
    "manual_entry_inset_px": "出生缩进",
    "manual_density_pitch_px": "弹间距",
    "corridor_width": "通道宽度",
    "lane_spread_px": "弹墙半宽",
    "spawn_safety_radius": "安全半径",
}

# 契约 §3.4 的强化中文名（id 顺序）
PERK_KEYS = (
    "energy_regen", "energy_max", "boss_heal", "quick_windup", "ring_density", "course_tight",
    "mine_wave", "shower_wave", "bullet_speed", "boss_speed", "boss_invuln", "kill_refund",
)
PERK_ZH = {
    "energy_regen": "加课", "energy_max": "扩招", "boss_heal": "教学评估优秀", "quick_windup": "提前点名",
    "ring_density": "桃李满园", "course_tight": "调课", "mine_wave": "深挖", "shower_wave": "加时",
    "bullet_speed": "快弹", "boss_speed": "教授步伐", "boss_invuln": "铁饭碗", "kill_refund": "挂科返点",
}

GLOBAL_ZH = {
    "boss.hp": "Boss 血量", "boss.speed": "Boss 移速", "boss.hurt_invuln_ticks": "Boss 受击无敌",
    "student.hp": "学生血量", "student.speed": "学生移速", "student.fire_interval_ticks": "学生开火间隔",
    "student.bullet_speed": "学生弹速", "energy.max": "能量上限", "energy.start": "开局能量",
    "energy.regen_per_sec": "能量回复", "boss_bullet.radius": "Boss 弹半径",
    "perk.first_wave": "首次强化波次", "perk.every_waves": "强化间隔波数",
    "student.nn_mix_permille": "学生 NN 混合千分比",
}

# 每个键对 Boss（玩家）一方的效果方向：+1 = 数值增大是加强，-1 = 数值增大是削弱，0 = 不定（只说“调整”）。
FIELD_DIRECTION = {
    "cost": -1, "windup_ticks": -1, "active_ticks": 0, "bullet_speed": +1, "wave_count": +1,
    "wave_interval_sec": 0, "manual_shots_per_wave": +1, "manual_arc_span_deg": +1,
    "manual_entry_inset_px": 0, "manual_density_pitch_px": -1, "lane_spread_px": +1,
    "spawn_safety_radius": -1,
}
# 经济系统 v2（参数表 ID 62..66，docs/final-sprint/economy-v2-spec.md §3）。econ.* 不属于任何招式前缀。
ECON_ZH = {
    "econ.ring.escalation_permille": "桃李苑递增费系数（‰）",
    "econ.course.escalation_permille": "课表递增费系数（‰）",
    "econ.mine.escalation_permille": "金矿递增费系数（‰）",
    "econ.shower.escalation_permille": "淋浴递增费系数（‰）",
    "econ.cost_cap_margin_permille": "递增费封顶余量（‰）",
}
# 递增系数越大，后续出招越贵 → 削弱 Boss；封顶余量越大，封顶越低 → 涨价空间越小 → 加强 Boss。
ECON_DIRECTION = {
    "econ.ring.escalation_permille": -1, "econ.course.escalation_permille": -1,
    "econ.mine.escalation_permille": -1, "econ.shower.escalation_permille": -1,
    "econ.cost_cap_margin_permille": +1,
}
SHOWER_CORRIDOR_DIRECTION = -1  # 淋浴缝隙越宽越好躲
COURSE_CORRIDOR_DIRECTION = 0   # 课表 corridor_width 手动路径只作校验


def key_pattern(key: str) -> str | None:
    head = key.split(".", 1)[0]
    return head if head in PATTERNS else None


def key_perk(key: str) -> str | None:
    if key.startswith("perk.") and key.endswith(".magnitude"):
        return key[len("perk."):-len(".magnitude")]
    return None


def key_zh(key: str) -> str:
    """参数键的中文名，例如 ring.cost → 桃李苑费用。"""
    p = key_pattern(key)
    if p:
        field = key.split(".", 1)[1]
        return PATTERN_ZH[p] + FIELD_ZH.get(field, field)
    perk = key_perk(key)
    if perk:
        return "强化「%s」幅度" % PERK_ZH.get(perk, perk)
    if key in ECON_ZH:
        return ECON_ZH[key]
    return GLOBAL_ZH.get(key, key)


def key_direction(key: str) -> int:
    """数值增大对 Boss 的效果：+1 加强，-1 削弱，0 不定。强化幅度增大一律视为加强该强化。"""
    p = key_pattern(key)
    if p:
        field = key.split(".", 1)[1]
        if field == "corridor_width":
            return SHOWER_CORRIDOR_DIRECTION if p == "shower" else COURSE_CORRIDOR_DIRECTION
        return FIELD_DIRECTION.get(field, 0)
    if key_perk(key):
        return +1
    return ECON_DIRECTION.get(key, 0)


def read_json(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path: str, obj: Any, indent: int | None = 1) -> None:
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(obj, f, ensure_ascii=False, indent=indent)
        f.write("\n")
    os.replace(tmp, path)


def canonical_params_key(params: dict) -> str:
    """参数字典的稳定指纹（用于缓存与去重）。"""
    s = json.dumps(sorted((k, float(v)) for k, v in params.items()), separators=(",", ":"))
    return hashlib.sha1(s.encode("utf-8")).hexdigest()[:16]


def file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def rel(path: str) -> str:
    """仓库内路径转为相对仓库根、正斜杠形式（写进证据文件，不泄露本机绝对路径）。"""
    try:
        r = os.path.relpath(os.path.abspath(path), ROOT)
    except ValueError:
        return path.replace("\\", "/")
    if r.startswith(".."):
        return path.replace("\\", "/")
    return r.replace("\\", "/")


def resolve(path: str) -> str:
    """相对路径按仓库根解析。"""
    return path if os.path.isabs(path) else os.path.join(ROOT, path)


def utf8_stdout() -> None:
    """Windows 控制台默认 GBK；统一按 UTF-8 输出中文。"""
    import sys
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass
