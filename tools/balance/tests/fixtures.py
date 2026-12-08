"""tools/balance 的测试共用夹具：合成参数表、合成评估单元。"""
from __future__ import annotations

import os

from tools.balance.common import PATTERNS, ROOT
from tools.balance.evaluate import EvalSettings

SIM = os.path.join(ROOT, "build", "native", "sim.exe")
EVAL_EXE = os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe")


def synthetic_table() -> dict:
    """与 sim --dump-params 同格式的小参数表（含 float32 打印噪声的边界，用来测夹紧）。"""
    rows = [
        ("ring.cost", 1, 10, 100, 15, 40, 25),
        ("ring.wave_interval_sec", 0, 0.100000001, 0.449999988, 0.150000006, 0.449999988, 0.300000012),
        ("ring.bullet_speed", 0, 200, 600, 280, 440, 360),
        ("course.cost", 1, 10, 100, 35, 70, 50),
        ("mine.spawn_safety_radius", 0, 20, 200, 60, 150, 120),
        ("shower.cost", 1, 30, 100, 60, 100, 100),
        ("course.corridor_width", 0, 110, 240, 110, 130, 130),
        ("boss.hp", 1, 1, 20, 4, 10, 6),
        ("perk.kill_refund.magnitude", 0, 0, 20, 1, 8, 4),
        ("perk.ring_density.magnitude", 0, 0, 12, 2, 8, 4),
        ("perk.energy_regen.magnitude", 0, 0, 1, 0.1, 0.4, 0.2),
    ]
    params = [{"index": i, "key": k, "is_int": it, "hard_min": hmin, "hard_max": hmax, "tune_min": tmin,
               "tune_max": tmax, "default": d} for i, (k, it, hmin, hmax, tmin, tmax, d) in enumerate(rows)]
    return {"config_version": 6, "config_hash": 1, "count": len(params), "params": params}


def settings(tiers=None) -> EvalSettings:
    return EvalSettings.from_dict({
        "bosses": [{"name": "b", "kind": "script", "preset": "skilled", "weight": 1.0}],
        "tiers": tiers or [{"name": "t0", "model": None, "target": {"kills_3min_median": [10, 30]}},
                           {"name": "t1", "model": None, "target": {"survival_median_sec": [90, 180]}}],
        "max_ticks": 10800, "threads": 1})


def unit(seed: int, tiers=("t0", "t1"), energy=(100, 100, 100, 100), kills=(1, 1, 1, 1), accepted=(4, 2, 5, 1),
         game_kills=20, ticks=10800, dead=False, boss="b", weight=1.0) -> dict:
    """合成一个评估单元（一个 Boss × 一个种子 × 各档位）。"""
    raw = {}
    for t in tiers:
        pats = {}
        for i, p in enumerate(PATTERNS):
            pats[p] = {"accepted": float(accepted[i]), "energy_spent": float(energy[i]), "kills": float(kills[i]),
                       "hits": 0.0, "bullets": 0.0, "attempts": float(accepted[i] + 1),
                       "rej_no_energy": 1.0, "rej_busy": 0.0, "rej_geometry": 0.0, "rej_no_target": 0.0}
        raw[t] = {"patterns": pats, "games": [{"seed": seed, "ticks": ticks, "kills": game_kills, "boss_dead": dead,
                                               "boss_hits_taken": 0, "perk_picks": 0, "accepted": list(accepted)}],
                  "idle_ticks": 0.0, "config_hash": 0, "student_model_hash": 0}
    return {"boss": boss, "weight": weight, "seeds": [seed], "tiers": raw, "setup": {}}
