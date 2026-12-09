"""招数强度自适应迭代（第二环的完整形态）：适应 → 评估 → 收敛判定 → 搜索 → 留出把关 → 出补丁 → （可选）发布。

用法（仓库根目录；详见 docs/final-sprint/balance-adaptive.md）：
    .venv/Scripts/python.exe -m tools.balance.iterate --config tools/balance/configs/adapt-v7.json
    .venv/Scripts/python.exe -m tools.balance.iterate --config tools/balance/configs/adapt-v7.json --resume
    .venv/Scripts/python.exe -m tools.balance.iterate --smoke            # 极小冒烟（跳过适应训练，2 线程）
    .venv/Scripts/python.exe -m tools.balance.iterate --config … --ship-pending   # 冻结窗口结束后补发已接受的补丁

状态机：每轮的每一步完成后在 round-NN/ 下写一个标记文件（adapt.json、eval.json、search.json、holdout.json、summary.json），
--resume 时已完成的步骤直接读回，不重复训练/评估；运行中途被打断，下次从未完成的那一步继续。
四个步骤（适应、评估、搜索、留出）加出补丁（make_patch）都经 Steps 接口注入：真实实现在 iterate_steps.py，
测试用假实现。本文件只含决策逻辑，不碰训练进程、不联网。

数据口径：全部是 AI 虚拟玩家对局（danmaku_eval 与训练环境），不是真人数据；有真人占比文件时目标函数的 human 项自动参与。
平衡原则：补丁对所有玩家公开、带版本号与更新日志，不做按单个玩家的暗调；?baseline=1 经典模式不受补丁影响（由网页处理）。
"""
from __future__ import annotations

import argparse
import copy
import csv
import datetime as dt
import hashlib
import json
import math
import os
import statistics
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Sequence

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance import objective as obj  # noqa: E402
from tools.balance.common import PATTERNS, ROOT, read_json, rel, resolve, utf8_stdout, write_json  # noqa: E402

DATA_SOURCE = "AI virtual players (danmaku_eval / training env), not human data"
DEFAULT_PATCH = {"version": 6, "name": "cfg6 默认规则", "params": []}

DEFAULT_CFG: dict = {
    "name": "adapt",
    "base_config": "tools/balance/configs/v7.json",
    "start_patch": ["tools/balance/runs/bal7/patch/patch_v7.json", "apps/web/src/content/patch.json"],
    "initial_boss": {"udnn": "tools/train/runs/boss-b1/models/boss_07630.udnn",
                     "pt": "tools/train/runs/boss-b1/ckpt/ckpt_07630.pt"},
    "reuse_boss_run": None,
    "max_rounds": 4,
    "adapt": {"enabled": True, "steps": 150_000_000, "template": "tools/train/configs/boss-adapt-r.json",
              "poll_sec": 120, "timeout_hours": 12.0, "max_restarts": 2, "stall_hours": 2.0,
              "keep_ckpts": 2, "min_free_gb": 5.0},
    "convergence": {"band": [0.15, 0.40], "stagnation_min_drop": 0.10, "stagnation_window": 2,
                    "min_distinct": 16, "require_env_rand": True, "oscillation_frac": 0.6, "oscillation_min_params": 3},
    "eval": {"seeds": {"first": 4100001, "count": 64}, "threads": 4,
             "pool_weights": {"nn": 0.4, "skilled": 0.3, "casual": 0.3},
             "env_rand": {"enabled": False, "randomize": 0.25, "count": 32, "tiers": ["t2", "t4"]}},
    "search": {"pool": {"nn_current": 0.4, "nn_previous": 0.2, "skilled": 0.2, "casual": 0.2},
               "trust_region": 0.25, "cumulative_trust": 0.5, "generations": 30, "popsize": 14, "sigma0": 0.2, "seed": 7,
               "seed_first": 3100001, "seed_stride": 1000, "seed_count": 32, "threads": 4, "max_minutes": 0.0},
    "holdout": {"workers": 4, "threads": 4, "bootstrap": None, "count": None, "bonferroni": True},
    # 有效样本闸门：留出判据只看“补丁是否更好”，不看这一轮评估本身有没有有效样本。
    # 第 2 轮曾在 t4 distinct=1（t4 每局都卡在同一僵局）时接受补丁，见 tools/train/runs/stalemate-matrix/ 的诊断。
    "gates": {"enabled": True, "min_distinct": 8, "min_kills_per_min_t4": 1.0, "max_boss_dead_rate_t4": 0.7},
    "human": None,
    "ship": {"auto_ship": False, "when": "final", "server": None,
             "freeze": {"start": "2026-12-10T16:00:00", "end": "2026-12-11T02:00:00"}, "allow_ship_in_freeze": False},
}
DEFAULT_FREEZE = DEFAULT_CFG["ship"]["freeze"]


def deep_merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


# ───────────────────────── 小工具 ─────────────────────────

def fnv1a32(data: bytes) -> int:
    h = 2166136261
    for b in data:
        h = ((h ^ b) * 16777619) & 0xFFFFFFFF
    return h


def file_hashes(path: str) -> dict:
    with open(resolve(path), "rb") as f:
        data = f.read()
    return {"sha256": hashlib.sha256(data).hexdigest(), "fnv1a": fnv1a32(data)}


@dataclass
class Patch:
    version: int
    name: str
    params: list
    path: str | None = None
    notes: str = ""

    def values(self) -> dict:
        return {str(k): float(v) for k, v in self.params}

    def to_json(self) -> dict:
        return {"version": self.version, "name": self.name, "notes": self.notes, "params": self.params}

    @staticmethod
    def from_json(d: dict, path: str | None = None) -> "Patch":
        return Patch(int(d.get("version", 6)), str(d.get("name", "")), [[str(k), v] for k, v in d.get("params", [])],
                     path, str(d.get("notes", "")))


def load_start_patch(spec) -> tuple[Patch, str]:
    """起点补丁：候选路径依次找，第一个存在且 version ≥ 7 的；都没有就用默认配置 v6。返回 (补丁, 来源说明)。"""
    cands = [spec] if isinstance(spec, str) else list(spec or [])
    for c in cands:
        if c is None or str(c).lower() == "none":
            return Patch(**DEFAULT_PATCH), "none（默认配置 v6）"
        p = resolve(c)
        if os.path.isfile(p):
            d = read_json(p)
            if int(d.get("version", 6)) >= 7:
                return Patch.from_json(d, rel(p)), rel(p)
    return Patch(**DEFAULT_PATCH), "没有 v7 补丁，从默认配置 v6 起"


# ───────────────────────── 指标与判定（纯函数） ─────────────────────────

def _metric_list(share_metric) -> list[str]:
    return list(share_metric) if isinstance(share_metric, (list, tuple)) else [share_metric]


def imbalance_index(metrics: dict, tiers: Sequence[dict], band: Sequence[float],
                    share_metric=("energy_share", "use_share")) -> float:
    """失衡指数 = objective.py 的 share 项：各档位四招占比偏离 [lo,hi] 的距离之和（多个口径取平均），按档位权重平均。"""
    w = [float(t.get("weight", 1.0)) for t in tiers]
    tot = sum(w)
    ms = _metric_list(share_metric)
    acc = 0.0
    for wt, t in zip(w, tiers):
        tm = metrics["tiers"][t["name"]]
        acc += wt / tot * sum(obj.band_penalty(obj.tier_shares(tm, m), band) for m in ms) / len(ms)
    return float(acc)


def difficulty_report(metrics: dict, tiers: Sequence[dict]) -> dict:
    """各档位难度目标（target）的偏差：{tier: {指标: {value, target, penalty}}}、总和与是否全部在带内。"""
    out, total = {}, 0.0
    for t in tiers:
        tm = metrics["tiers"][t["name"]]
        dd = {}
        for key, rng in (t.get("target") or {}).items():
            val = obj.TARGET_GETTERS[key](tm)
            pen = obj.interval_penalty(val, rng[0], rng[1])
            dd[key] = {"value": val, "target": list(rng), "penalty": pen}
            total += pen
        out[t["name"]] = dd
    return {"by_tier": out, "penalty_sum": total, "in_band": total <= 1e-12}


def overall_share_check(metrics: dict, band: Sequence[float]) -> dict:
    """加权档位（overall）上四招能量占比与次数占比是否都落在带内。仅作辅助：加权平均会掩盖档位间互补失衡。"""
    pats = metrics["overall"]["patterns"]
    e = {p: float(pats[p]["energy_share"]) for p in PATTERNS}
    u = {p: float(pats[p]["use_share"]) for p in PATTERNS}
    lo, hi = band
    ok_e = all(lo <= v <= hi for v in e.values())
    ok_u = all(lo <= v <= hi for v in u.values())
    return {"energy_share": e, "use_share": u, "energy_ok": ok_e, "use_ok": ok_u, "ok": ok_e and ok_u}


def _shares_ok(shares: dict, band: Sequence[float]) -> bool:
    return all(band[0] <= float(v) <= band[1] for v in shares.values())


def tier_share_check(metrics: dict, tiers: Sequence[dict], band: Sequence[float]) -> dict:
    """逐档位检查：每个权重 > 0 的档位自己的四招能量占比与次数占比都在带内才算达标（与失衡指数同粒度）。
    某档位能量或次数总量为 0（Boss 不出招）标 degenerate，永远不达标。"""
    by_tier, ok_all, degen = {}, True, []
    for t in tiers:
        if float(t.get("weight", 1.0)) <= 0:
            continue
        tm = metrics["tiers"][t["name"]]
        e = {p: float(tm["patterns"][p]["energy_share"]) for p in PATTERNS}
        u = {p: float(tm["patterns"][p]["use_share"]) for p in PATTERNS}
        dg = sum(e.values()) < 1e-9 or sum(u.values()) < 1e-9
        ok_e, ok_u = _shares_ok(e, band), _shares_ok(u, band)
        by_tier[t["name"]] = {"energy_share": e, "use_share": u, "energy_ok": ok_e, "use_ok": ok_u,
                              "degenerate": dg, "ok": bool(ok_e and ok_u and not dg)}
        ok_all = ok_all and by_tier[t["name"]]["ok"]
        if dg:
            degen.append(t["name"])
    return {"by_tier": by_tier, "ok": bool(ok_all), "degenerate_tiers": degen,
            "energy_ok": all(v["energy_ok"] for v in by_tier.values()),
            "use_ok": all(v["use_ok"] for v in by_tier.values())}


def sample_check(tiers: Sequence[dict], distinct: dict | None, min_distinct: int) -> dict:
    """有效不同局数闸门：NN 对 NN 评估是确定性的，每个加权档位的“不同结果签名局数”必须 >= min_distinct 才允许判收敛。
    distinct 缺失（评估没提供）也算样本不足。"""
    per = ((distinct or {}).get("nn_by_tier")) or {}
    insufficient, seen = [], {}
    for t in tiers:
        if float(t.get("weight", 1.0)) <= 0:
            continue
        n = per.get(t["name"])
        seen[t["name"]] = n
        if min_distinct > 0 and (n is None or int(n) < min_distinct):
            insufficient.append(t["name"])
    return {"min_distinct": int(min_distinct), "nn_by_tier": seen, "insufficient": insufficient,
            "ok": not insufficient}


def env_rand_check(env_rand: dict | None, band: Sequence[float], min_distinct: int) -> dict | None:
    """参数随机化路径（真实分散）的占比核对：每个跑过的档位，能量与次数占比都在带内，且有效不同局数够。"""
    if not env_rand:
        return None
    out, ok = {}, True
    for tier, r in env_rand.items():
        n, games = r.get("distinct_games"), int(r.get("games", 0))
        need = min(int(min_distinct), games) if min_distinct > 0 else 0
        t_ok = _shares_ok(r["energy_share"], band) and _shares_ok(r["use_share"], band) and (n is None or int(n) >= need)
        out[tier] = {"ok": bool(t_ok), "distinct_games": n, "games": games}
        ok = ok and t_ok
    return {"by_tier": out, "ok": bool(ok)}


def check_convergence(nn: dict, pool: dict, tiers: Sequence[dict], band: Sequence[float],
                      distinct: dict | None = None, min_distinct: int = 0, env_rand: dict | None = None,
                      require_env_rand: bool = True) -> dict:
    """收敛 = 每个加权档位自己的四招占比（能量与次数）都在带内 且 混合池难度指标在目标带内
    且 有效不同局数够（min_distinct>0 时） 且 无退化档位 且（有参数随机化结果时）它的占比也在带内。"""
    sh = overall_share_check(nn, band)
    tc = tier_share_check(nn, tiers, band)
    sh = dict(sh, by_tier=tc["by_tier"], overall_ok=sh["ok"], ok=tc["ok"], energy_ok=tc["energy_ok"], use_ok=tc["use_ok"],
              degenerate_tiers=tc["degenerate_tiers"])
    df = difficulty_report(pool, tiers)
    sm = sample_check(tiers, distinct, min_distinct) if min_distinct > 0 else {"min_distinct": 0, "ok": True, "insufficient": []}
    er = env_rand_check(env_rand, band, min_distinct)
    env_ok = True if (er is None or not require_env_rand) else er["ok"]
    return {"shares": sh, "difficulty": df, "samples": sm, "env_rand": er,
            "degenerate": bool(tc["degenerate_tiers"]),
            "converged": bool(sh["ok"] and df["in_band"] and sm["ok"] and env_ok and not tc["degenerate_tiers"])}


def stagnated(indices: Sequence[float], min_drop: float = 0.10, window: int = 2) -> bool:
    """连续 window 轮失衡指数相对上一轮的下降比例都不足 min_drop → True。上升也算“下降不足”。"""
    if len(indices) < window + 1:
        return False
    for i in range(len(indices) - window, len(indices)):
        prev, cur = indices[i - 1], indices[i]
        drop = (prev - cur) / prev if prev > 1e-12 else 1.0
        if drop >= min_drop:
            return False
    return True


def oscillating(history: Sequence[dict], frac: float = 0.6, min_params: int = 3) -> bool:
    """相邻两轮补丁的调整方向在多数被调整的键上相反（A→B→A 摆动）。history 为最近三个补丁的参数字典 [P_{k-2},P_{k-1},P_k]。"""
    if len(history) < 3:
        return False
    a, b, c = history[-3:]
    changed = reversed_ = 0
    for key in set(a) & set(b) & set(c):
        d1, d2 = b[key] - a[key], c[key] - b[key]
        if abs(d1) < 1e-9 or abs(d2) < 1e-9:
            continue
        changed += 1
        if d1 * d2 < 0:
            reversed_ += 1
    return changed >= min_params and reversed_ / changed >= frac


def _fmt_num(v) -> str:
    """日志里的数值：整数也保留一位小数（1.0 而不是 1），其余按必要位数。"""
    f = float(v)
    if abs(f - round(f)) < 1e-9:
        return "%.1f" % f
    return ("%g" % f)


def _fmt_count(v) -> str:
    f = float(v)
    return ("%d" % int(round(f))) if abs(f - round(f)) < 1e-9 else ("%g" % f)


def _finite(v) -> bool:
    """NaN/Inf/非数值都算“没有可用数值”，不能当作通过闸门的证据。"""
    try:
        return math.isfinite(float(v))
    except (TypeError, ValueError):
        return False


def build_gate(gates: dict | None, ev: dict) -> dict | None:
    """把配置的 gates 段与本轮 eval 组装成 accept_decision 的 gate。
    distinct 取 eval.distinct_games.nn_by_tier（NN 对 NN 每档的不同结果签名局数）；
    t4 的击倒与 Boss 死亡率取 eval.report.nn.t4（danmaku_eval 对 NN Boss 的原始档位，不是混合池）。
    gates.enabled=false 时返回 None，行为与改动前一致。"""
    g = gates or {}
    if not g.get("enabled", True):
        return None
    ev = ev or {}
    nn_t4 = ((ev.get("report") or {}).get("nn") or {}).get("t4") or {}
    return {"distinct_by_tier": dict((ev.get("distinct_games") or {}).get("nn_by_tier") or {}),
            "kills_per_min_t4": nn_t4.get("kills_per_min"),
            "boss_dead_rate_t4": nn_t4.get("boss_dead_rate"),
            "min_distinct": int(g.get("min_distinct", 8)),
            "min_kills_per_min_t4": float(g.get("min_kills_per_min_t4", 1.0)),
            "max_boss_dead_rate_t4": float(g.get("max_boss_dead_rate_t4", 0.7))}


def gate_check(gate: dict | None) -> tuple[bool, list[str], dict]:
    """有效样本闸门：留出判据之外，再查这一轮评估本身是否可信（第 2 轮僵局就是这样漏过的）。
    检查三项：每个档位的不同结果局数 ≥ min_distinct；t4 击倒数/分 ≥ min_kills_per_min_t4（低于即僵局）；
    t4 Boss 死亡率 ≤ max_boss_dead_rate_t4。gate 为 None / 空 / enabled=false 时直接通过（等价改动前）。
    数据缺失（旧评估文件或测试夹具没有 t4）跳过并记入 missing，不当作拒绝；要拒绝必须给出具体数值。
    返回 (是否通过, 拒绝原因列表, 明细)；明细可直接写进 summary.json。"""
    if not gate or gate.get("enabled") is False:
        return True, [], {"enabled": False}
    md = int(gate.get("min_distinct") or 0)
    mk = gate.get("min_kills_per_min_t4")
    mx = gate.get("max_boss_dead_rate_t4")
    dbt = gate.get("distinct_by_tier") or {}
    kpm, dead = gate.get("kills_per_min_t4"), gate.get("boss_dead_rate_t4")
    reasons, missing = [], []
    for tier in sorted(dbt):
        n = dbt[tier]
        if n is None or not _finite(n):
            missing.append("%s.distinct" % tier)
        elif md > 0 and int(n) < md:
            reasons.append("有效样本不足：%s distinct=%s < %d" % (tier, _fmt_count(n), md))
    if kpm is None or not _finite(kpm):
        missing.append("t4.kills_per_min")
    elif mk is not None and float(kpm) < float(mk):
        reasons.append("t4 击倒 %.2f/分 < %s（僵局）" % (float(kpm), _fmt_num(mk)))
    if dead is None or not _finite(dead):
        missing.append("t4.boss_dead_rate")
    elif mx is not None and float(dead) > float(mx):
        reasons.append("t4 Boss 死亡率 %.2f > %s（Boss 过弱，最高难度档学生几乎必胜）" % (float(dead), _fmt_num(mx)))
    detail = {"enabled": True, "min_distinct": md, "distinct_by_tier": {t: dbt[t] for t in sorted(dbt)},
              "kills_per_min_t4": kpm, "boss_dead_rate_t4": dead, "min_kills_per_min_t4": mk,
              "max_boss_dead_rate_t4": mx, "missing": missing, "ok": not reasons}
    return (not reasons), reasons, detail


def _holdout_decision(ho: dict, bonferroni: bool = False) -> tuple[bool, str]:
    """原有留出判据：只有选定了候选、点估计优于 P_k、且差值区间上界 < 0 才接受。
    区间默认是未校正 95%；留出从前 N 名里选点估计最优者会有赢家诅咒。bonferroni=True 且 ho 给出 n_candidates=m>1 时，
    用正态近似把 95% 区间还原成标准误，再按 m 个候选做 Bonferroni 校正（单侧 alpha=0.025/m）重判上界。
    多轮顺序把关仍会累积假阳性，这里不做跨轮校正（见 docs/final-sprint/balance-adaptive.md）。"""
    if not ho.get("label"):
        return False, ho.get("reason") or "留出复评没有候选优于 P_k"
    pd = ho.get("point_delta")
    hi = (ho.get("ci95") or [None, None])[1]
    if pd is None or hi is None or not (pd < 0):
        return False, "点估计未优于 P_k（差值 %s）" % pd
    if not (hi < 0):
        return False, "差值 95%% 区间上界 %.4f ≥ 0：改进不显著" % hi
    m = int(ho.get("n_candidates") or 1)
    if bonferroni and m > 1:
        lo = ho["ci95"][0]
        se = (hi - lo) / (2 * 1.959964)
        z = statistics.NormalDist().inv_cdf(1 - 0.025 / m)
        hi_c = pd + z * se
        if not (hi_c < 0):
            return False, "Bonferroni（%d 个候选）校正后区间上界 %.4f ≥ 0：改进不显著（未校正 95%% 上界 %.4f）" % (m, hi_c, hi)
        return True, "点估计 %.4f，95%% 区间 [%.4f, %.4f]；Bonferroni（%d 个候选）校正上界 %.4f < 0" % (pd, lo, hi, m, hi_c)
    return True, "点估计 %.4f，95%% 区间 [%.4f, %.4f]，上界 < 0（未校正，候选数 %d）" % (pd, ho["ci95"][0], hi, m)


def accept_decision_detail(ho: dict, bonferroni: bool = False, gate: dict | None = None
                           ) -> tuple[bool, str, str | None, dict]:
    """accept_decision 的带阶段版本，供 Runner 写 stop_reason 与 summary。
    返回 (是否接受, 中文原因, 阶段, 闸门明细)：阶段 None=接受；"holdout"=留出判据不通过；
    "gate"=留出判据通过但有效样本闸门不通过（此时也不接受，不写补丁、不推进版本）。"""
    gok, greasons, gdetail = gate_check(gate)
    ok, why = _holdout_decision(ho, bonferroni)
    if not ok:
        return False, why, "holdout", gdetail
    if not gok:
        pd = ho.get("point_delta")
        return False, "留出判据通过（点估计 %s），但有效样本闸门不通过：%s" % (
            ("%.4f" % pd) if pd is not None else "—", "；".join(greasons)), "gate", gdetail
    return True, why, None, gdetail


def accept_decision(ho: dict, bonferroni: bool = False, gate: dict | None = None) -> tuple[bool, str]:
    """接受 = 留出判据通过 且（给出门时）有效样本闸门通过。gate 由 build_gate 从配置与本轮 eval 组装。"""
    ok, why, _stage, _detail = accept_decision_detail(ho, bonferroni, gate)
    return ok, why


# ───────────────────────── 信赖域与 Boss 池 ─────────────────────────

def narrow_table(table: dict, keys: Sequence[str], base_vals: dict, frac: float = 0.25,
                 anchor_vals: dict | None = None, anchor_frac: float | None = None) -> tuple[dict, float]:
    """信赖域：把搜索键的调参区间收窄到 [b − frac·w, b + frac·w] ∩ 原区间（w = 原调参区间宽度，b = P_k 的值）。
    给了 anchor_vals/anchor_frac 时再与累计信赖域 [a − anchor_frac·w, a + anchor_frac·w]（a = 起点补丁的值）取交，
    防止多轮每轮 25% 的小步累计漂移出起点太远。返回 (新参数表, 窗口宽度/原宽度 的平均)；硬边界不变。非搜索键原样保留。"""
    t = copy.deepcopy(table)
    ks = set(keys)
    ratios = []
    for p in t["params"]:
        if p["key"] not in ks:
            continue
        lo0, hi0 = float(p["tune_min"]), float(p["tune_max"])
        w = hi0 - lo0
        b = float(base_vals.get(p["key"], p["default"]))
        b = min(max(b, lo0), hi0)
        lo, hi = max(lo0, b - frac * w), min(hi0, b + frac * w)
        if anchor_vals is not None and anchor_frac is not None:
            a = float(anchor_vals.get(p["key"], p["default"]))
            alo, ahi = a - anchor_frac * w, a + anchor_frac * w
            nlo, nhi = max(lo, alo), min(hi, ahi)
            if nlo > nhi:  # P_k 已在累计窗口之外（手工补丁等）：退化为贴近累计窗口边界的单点
                nlo = nhi = min(max(b, alo), ahi)
            lo, hi = nlo, nhi
        p["tune_min"], p["tune_max"] = lo, hi
        ratios.append((hi - lo) / w if w > 0 else 1.0)
    return t, (sum(ratios) / len(ratios) if ratios else 1.0)


def trust_violations(table: dict, keys: Sequence[str], base_vals: dict, new_vals: dict, frac: float = 0.25,
                     tol: float = 1e-6, anchor_vals: dict | None = None, anchor_frac: float | None = None) -> list[str]:
    """检查新补丁相对 P_k 在每个搜索键上的变化是否不超过原调参区间宽度的 frac；返回违规描述（空 = 通过）。"""
    by = {p["key"]: p for p in table["params"]}
    bad = []
    for k in keys:
        info = by[k]
        w = float(info["tune_max"]) - float(info["tune_min"])
        b = float(base_vals.get(k, info["default"]))
        v = float(new_vals.get(k, info["default"]))
        if abs(v - b) > frac * w + tol:
            bad.append("%s：|%.6g − %.6g| = %.6g > %.0f%%×%.6g" % (k, v, b, abs(v - b), 100 * frac, w))
        if anchor_vals is not None and anchor_frac is not None:
            a = float(anchor_vals.get(k, info["default"]))
            if abs(v - a) > anchor_frac * w + tol:
                bad.append("%s：相对起点累计 |%.6g − %.6g| = %.6g > %.0f%%×%.6g" % (k, v, a, abs(v - a), 100 * anchor_frac, w))
    return bad


def build_search_pool(cfg: dict, current: dict, previous: dict) -> list[dict]:
    """搜索用的 Boss 池：本轮适应后的 NN Boss + 上一轮 NN Boss（防止只对最新对手过拟合、补丁来回摆动）+ 脚本 skilled/casual。
    current/previous 是 {udnn, ...}；第 1 轮的“上一轮”= 适应前的初始 Boss。"""
    w = cfg["search"]["pool"]
    return [
        {"name": "nn_current", "kind": "model", "model": current["udnn"], "weight": float(w["nn_current"])},
        {"name": "nn_previous", "kind": "model", "model": previous["udnn"], "weight": float(w["nn_previous"])},
        {"name": "skilled", "kind": "script", "preset": "skilled", "weight": float(w["skilled"])},
        {"name": "casual", "kind": "script", "preset": "casual", "weight": float(w["casual"])},
    ]


# ───────────────────────── 冻结窗口与发布 ─────────────────────────

def parse_local(s: str) -> dt.datetime:
    return dt.datetime.fromisoformat(s)


def is_frozen(now: dt.datetime, freeze: dict | None) -> bool:
    """本地时间落在 [start, end) 内禁止推送（12-10 晚上真人试玩，新补丁会让旧补丁局 patch_outdated 不计榜）。"""
    if not freeze:
        return False
    return parse_local(freeze["start"]) <= now.replace(tzinfo=None) < parse_local(freeze["end"])


def effective_freeze(ship_cfg: dict) -> dict | None:
    """生效的冻结窗口：配置里 freeze 置空也回退到默认窗口，只有显式 allow_ship_in_freeze=true 才放行。"""
    if ship_cfg.get("allow_ship_in_freeze"):
        return None
    return ship_cfg.get("freeze") or DEFAULT_FREEZE


class Shipper:
    """发布接口：push（推送到服务器）与 embed（写入网页内嵌补丁）。真实实现在 iterate_steps.py；测试用假实现。"""

    def push(self, patch_path: str, server: str) -> dict:  # pragma: no cover - 接口
        raise NotImplementedError

    def embed(self, patch_path: str) -> dict:  # pragma: no cover - 接口
        raise NotImplementedError


class Steps:
    """可注入的步骤接口（真实实现 iterate_steps.RealSteps；测试用假实现）。每个方法返回可 JSON 化的字典。"""

    def adapt(self, ctx: "RoundCtx") -> dict:  # 返回 {udnn, pt, source, ...}（路径相对仓库根）
        raise NotImplementedError

    def evaluate(self, ctx: "RoundCtx", patch: Patch, boss: dict) -> dict:  # {nn, pool, skilled, casual, ...}
        raise NotImplementedError

    def search(self, ctx: "RoundCtx", patch: Patch, pool: list[dict]) -> dict:  # {run_dir, ...}
        raise NotImplementedError

    def holdout(self, ctx: "RoundCtx", search: dict) -> dict:  # {label, significant, point_delta, ci95, ...}
        raise NotImplementedError

    def make_patch(self, ctx: "RoundCtx", search: dict, holdout: dict, version: int) -> dict:  # patch JSON
        raise NotImplementedError


@dataclass
class RoundCtx:
    k: int
    dir: str
    cfg: dict
    tiers: list
    out_dir: str
    log: Callable[[str], None] = print
    extra: dict = field(default_factory=dict)


# ───────────────────────── 状态机 ─────────────────────────

class Runner:
    def __init__(self, cfg: dict, out_dir: str, steps: Steps, shipper: Shipper | None = None,
                 now: Callable[[], dt.datetime] = dt.datetime.now, log: Callable[[str], None] | None = None):
        self.cfg = cfg
        self.out_dir = resolve(out_dir)
        self.steps = steps
        self.shipper = shipper
        self.now = now
        self._log = log or (lambda s: print(s, flush=True))
        base = read_json(resolve(cfg["base_config"])) if cfg.get("base_config") else {}
        self.tiers = [{"name": t["name"], "weight": float(t.get("weight", 1.0)), "target": t.get("target") or {}}
                      for t in (cfg.get("tiers") or base.get("eval", {}).get("tiers", []))]
        if not self.tiers:
            raise SystemExit("配置里没有学生档位（base_config.eval.tiers 或 tiers）")
        self.share_metric = (base.get("objective") or {}).get("share_metric", ["energy_share", "use_share"])
        self.share_metric = cfg.get("share_metric", self.share_metric)

    # --- 路径与日志 ---
    def log(self, s: str) -> None:
        self._log("[%s] %s" % (dt.datetime.now().strftime("%H:%M:%S"), s))

    def round_dir(self, k: int) -> str:
        return os.path.join(self.out_dir, "round-%02d" % k)

    def _p(self, k: int, name: str) -> str:
        return os.path.join(self.round_dir(k), name)

    def _step(self, k: int, marker: str, fn: Callable[[], dict], label: str) -> dict:
        """有标记文件则读回（不重做），否则执行并写标记。"""
        p = self._p(k, marker)
        if os.path.isfile(p):
            self.log("第 %d 轮 %s：已完成，读回 %s" % (k, label, marker))
            return read_json(p)
        self.log("第 %d 轮 %s：开始" % (k, label))
        t0 = time.time()
        res = fn()
        res = dict(res, _elapsed_s=round(time.time() - t0, 1)) if isinstance(res, dict) and "_elapsed_s" not in res else res
        write_json(p, res)
        self.log("第 %d 轮 %s：完成（%.0f 秒）" % (k, label, time.time() - t0))
        return res

    # --- 初始化与续跑 ---
    def _init(self, resume: bool) -> None:
        sp = os.path.join(self.out_dir, "state.json")
        if os.path.isfile(sp):
            if not resume:
                raise SystemExit("运行目录已有 state.json；续跑请加 --resume，或换一个 name")
            st = read_json(sp)
            if st.get("config_sha1") != self._cfg_sha1():
                self.log("警告：配置与上次运行不同（config_sha1 变了）；以本次配置继续，已完成的步骤不重做")
            st["config_sha1"] = self._cfg_sha1()
            st["resumed_at"] = dt.datetime.now().isoformat(timespec="seconds")
            write_json(sp, st)
            return
        if resume:
            raise SystemExit("--resume 但没有找到 %s" % sp)
        os.makedirs(self.out_dir, exist_ok=True)
        patch, src = load_start_patch(self.cfg["start_patch"])
        os.makedirs(self.round_dir(1), exist_ok=True)
        write_json(self._p(1, "patch_in.json"), patch.to_json())
        write_json(os.path.join(self.out_dir, "config.used.json"), self.cfg)
        write_json(sp, {"name": self.cfg["name"], "config_sha1": self._cfg_sha1(), "start_patch": src,
                        "start_version": patch.version, "created_at": dt.datetime.now().isoformat(timespec="seconds"),
                        "data_source": DATA_SOURCE})
        self.log("新运行 %s：起点补丁 v%d（%s）" % (self.cfg["name"], patch.version, src))

    def _cfg_sha1(self) -> str:
        return hashlib.sha1(json.dumps(self.cfg, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()[:12]

    def _boss_before(self, k: int) -> dict:
        """第 k 轮适应前的 Boss（也是搜索池里的“上一轮 Boss”）：上一轮适应后的 Boss，第 1 轮为初始 Boss。"""
        if k == 1:
            ib = dict(self.cfg["initial_boss"])
            ib.setdefault("source", "initial")
            ib.update(file_hashes(ib["udnn"]))
            return ib
        return read_json(self._p(k - 1, "adapt.json"))

    def _nn_imbalances(self, upto: int) -> list[float]:
        out = []
        for j in range(1, upto + 1):
            p = self._p(j, "converge.json")
            if os.path.isfile(p):
                c = read_json(p)
                if not c.get("degenerate"):  # 退化轮（某档位 Boss 不出招）的指数不可比，不参与停滞判断
                    out.append(float(c["imbalance_nn"]))
        return out

    def _patch_values(self, k: int) -> dict:
        pin = self._p(k, "patch_in.json")
        return Patch.from_json(read_json(pin), rel(pin)).values()

    # --- 主流程 ---
    def run(self, resume: bool = False) -> dict:
        self._init(resume)
        fp = os.path.join(self.out_dir, "final.json")
        if os.path.isfile(fp):  # 已完成的运行：不重复收尾/发布（继续跑更多轮请换 name 或先删除 final.json）
            self.log("final.json 已存在：运行已完成，不重复收尾与发布")
            return read_json(fp)
        stop_reason, last_k = None, 0
        for k in range(1, int(self.cfg["max_rounds"]) + 1):
            last_k = k
            stop_reason = self._round(k)
            if stop_reason:
                break
        final = self._finish(last_k, stop_reason)
        return final

    def _round(self, k: int) -> str | None:
        rd = self.round_dir(k)
        os.makedirs(rd, exist_ok=True)
        sp = self._p(k, "summary.json")
        if os.path.isfile(sp):
            self.log("第 %d 轮：summary.json 已存在，跳过" % k)
            return read_json(sp).get("stop_reason")
        patch = Patch.from_json(read_json(self._p(k, "patch_in.json")), rel(self._p(k, "patch_in.json")))
        ctx = RoundCtx(k, rd, self.cfg, self.tiers, self.out_dir, self.log)
        prev = self._boss_before(k)
        ctx.extra["previous_boss"] = prev
        ctx.extra["patch"] = patch
        ctx.extra["start_patch"] = Patch.from_json(read_json(self._p(1, "patch_in.json")), rel(self._p(1, "patch_in.json")))
        band = self.cfg["convergence"]["band"]

        # 1 适应
        boss = self._step(k, "adapt.json", lambda: self.steps.adapt(ctx), "适应（Boss 在 P_%d 下续训）" % k)
        if "sha256" not in boss and boss.get("udnn"):
            boss = dict(boss, **file_hashes(boss["udnn"]))
        # 2 评估
        ev = self._step(k, "eval.json", lambda: self.steps.evaluate(ctx, patch, boss), "评估")
        # 3 收敛判定
        conv = self._converge_record(k, ev, band)
        summary = {
            "round": k, "data_source": DATA_SOURCE,
            "patch_in": {"version": patch.version, "name": patch.name, "n_params": len(patch.params), "path": patch.path},
            "boss": {k2: boss.get(k2) for k2 in ("udnn", "pt", "source", "sha256", "fnv1a", "out_dir", "update")},
            "previous_boss": {k2: prev.get(k2) for k2 in ("udnn", "sha256", "fnv1a")},
            "eval": {"imbalance_nn": conv["imbalance_nn"], "imbalance_pool": conv["imbalance_pool"],
                     "shares": conv["shares"], "difficulty_in_band": conv["difficulty"]["in_band"],
                     "difficulty_penalty": conv["difficulty"]["penalty_sum"], "converged": conv["converged"],
                     "distinct_games": ev.get("distinct_games"), "report": ev.get("report"),
                     "shares_by_tier_ok": {t: v["ok"] for t, v in conv["shares"]["by_tier"].items()},
                     "overall_shares_ok": conv["shares"]["overall_ok"], "samples": conv["samples"],
                     "env_rand": conv["env_rand"], "degenerate": conv["degenerate"]},
            "search": None, "holdout": None, "accepted": False, "patch_out": None, "stop_reason": None,
        }
        stop = None
        if conv["converged"]:
            stop = "converged"
        elif k >= int(self.cfg["max_rounds"]):
            stop = "max_rounds"
        elif k >= 3 and oscillating([self._patch_values(j) for j in (k - 2, k - 1, k)],
                                    float(self.cfg["convergence"].get("oscillation_frac", 0.6)),
                                    int(self.cfg["convergence"].get("oscillation_min_params", 3))):
            stop = "oscillating"
        else:
            cc = self.cfg["convergence"]
            if stagnated(self._nn_imbalances(k), cc["stagnation_min_drop"], cc["stagnation_window"]):
                stop = "stagnated"
        if stop:
            summary["stop_reason"] = stop
            self._write_summary(k, summary)
            return stop

        # 4 搜索
        pool = build_search_pool(self.cfg, boss, prev)
        ctx.extra["pool"] = pool
        sr = self._step(k, "search.json", lambda: self.steps.search(ctx, patch, pool), "搜索（信赖域 ±%d%%）" % round(
            100 * self.cfg["search"]["trust_region"]))
        summary["search"] = {k2: sr.get(k2) for k2 in ("run_dir", "baseline_total", "best_total", "generations_done",
                                                       "seeds", "reg_l1_scale", "pool")}
        # 5 留出把关（含有效样本闸门：留出通过但本轮评估本身不可信时同样不接受）
        ho = self._step(k, "holdout.json", lambda: self.steps.holdout(ctx, sr), "留出复评")
        gate = build_gate(self.cfg.get("gates"), ev)
        ok, why, stage, gdetail = accept_decision_detail(
            ho, bool(self.cfg["holdout"].get("bonferroni", True)), gate)
        summary["holdout"] = dict(ho, accept_reason=why)
        # gate.ok 如实记录闸门自己的三项检查（gate_check 的结论），不是“本轮是否由闸门拦下”：
        # 留出本身不通过时闸门若也失败，summary 里仍写 ok=false，避免与同一条明细里的 distinct 数值自相矛盾。
        summary["gate"] = dict(gdetail, ok=bool(gdetail.get("ok", True)))
        if gate is not None and gdetail.get("missing"):
            # 缺字段按原规则放行，但必须留声：eval.json 改名/结构变化时不能静默失效。
            self.log("第 %d 轮：闸门数据缺失 %s，按原规则放行；请检查 eval.json 字段" % (
                k, "、".join(gdetail["missing"])))
        summary["accepted"] = ok
        if not ok:
            reason = "gate_rejected" if stage == "gate" else "holdout_not_significant"
            summary["stop_reason"] = reason
            self._write_summary(k, summary)
            if stage == "gate":
                self.log("第 %d 轮：闸门拒绝（%s）；不写补丁、不推进版本，停止" % (k, why))
            else:
                self.log("第 %d 轮：不接受（%s），停止" % (k, why))
            return reason
        # 出补丁：版本号 = P_k + 1
        nv = patch.version + 1
        newp = self._step(k, "patch_out.json", lambda: self.steps.make_patch(ctx, sr, ho, nv), "生成补丁 v%d" % nv)
        if int(newp["version"]) != nv:
            raise RuntimeError("补丁版本 %s 不是 P_k.version+1 = %d" % (newp["version"], nv))
        os.makedirs(self.round_dir(k + 1), exist_ok=True)
        pin = self._p(k + 1, "patch_in.json")
        if not os.path.isfile(pin):
            write_json(pin, {x: newp[x] for x in ("version", "name", "notes", "params")})
        summary["patch_out"] = {"version": nv, "name": newp.get("name"), "n_params": len(newp["params"]),
                                "path": rel(self._p(k, "patch_out.json"))}
        self._write_summary(k, summary)
        if self.cfg["ship"].get("when") == "each":
            self._ship(rel(self._p(k, "patch_out.json")), nv)
        return None

    def _converge_record(self, k: int, ev: dict, band) -> dict:
        p = self._p(k, "converge.json")
        if os.path.isfile(p):
            return read_json(p)
        cc = self.cfg["convergence"]
        c = check_convergence(ev["nn"], ev["pool"], self.tiers, band, ev.get("distinct_games"),
                              int(cc.get("min_distinct", 0)), ev.get("env_rand"), bool(cc.get("require_env_rand", True)))
        c["imbalance_nn"] = imbalance_index(ev["nn"], self.tiers, band, self.share_metric)
        c["imbalance_pool"] = imbalance_index(ev["pool"], self.tiers, band, self.share_metric)
        c["imbalance_energy_only_nn"] = imbalance_index(ev["nn"], self.tiers, band, ["energy_share"])
        c["share_metric"] = self.share_metric
        write_json(p, c)
        self.log("第 %d 轮：失衡指数 NN %.4f / 混合池 %.4f，难度在带内 %s，逐档位占比达标 %s，样本不足档位 %s，退化 %s，收敛 %s" % (
            k, c["imbalance_nn"], c["imbalance_pool"], c["difficulty"]["in_band"], c["shares"]["ok"],
            c["samples"].get("insufficient"), c["degenerate"], c["converged"]))
        return c

    def _write_summary(self, k: int, summary: dict) -> None:
        write_json(self._p(k, "summary.json"), summary)
        self.write_iterations()

    # --- 汇总表 ---
    CSV_FIELDS = (["round", "patch_version", "boss_sha256", "boss_fnv1a", "imbalance_nn", "imbalance_pool",
                   "difficulty_in_band", "difficulty_penalty", "converged"] +
                  ["energy_" + p for p in PATTERNS] + ["use_" + p for p in PATTERNS] +
                  ["search_baseline", "search_best", "holdout_delta", "holdout_ci_lo", "holdout_ci_hi", "accepted",
                   "next_version", "stop_reason"])

    def write_iterations(self) -> None:
        rows = []
        for j in range(1, int(self.cfg["max_rounds"]) + 1):
            p = self._p(j, "summary.json")
            if not os.path.isfile(p):
                continue
            s = read_json(p)
            e, h = s["eval"], s.get("holdout") or {}
            sr = s.get("search") or {}
            r = {"round": j, "patch_version": s["patch_in"]["version"], "boss_sha256": (s["boss"] or {}).get("sha256"),
                 "boss_fnv1a": (s["boss"] or {}).get("fnv1a"), "imbalance_nn": round(e["imbalance_nn"], 6),
                 "imbalance_pool": round(e["imbalance_pool"], 6), "difficulty_in_band": e["difficulty_in_band"],
                 "difficulty_penalty": round(e["difficulty_penalty"], 6), "converged": e["converged"],
                 "search_baseline": sr.get("baseline_total"), "search_best": sr.get("best_total"),
                 "holdout_delta": h.get("point_delta"), "holdout_ci_lo": (h.get("ci95") or [None, None])[0],
                 "holdout_ci_hi": (h.get("ci95") or [None, None])[1], "accepted": s["accepted"],
                 "next_version": (s.get("patch_out") or {}).get("version"), "stop_reason": s.get("stop_reason")}
            for pt in PATTERNS:
                r["energy_" + pt] = round(e["shares"]["energy_share"][pt], 4)
                r["use_" + pt] = round(e["shares"]["use_share"][pt], 4)
            rows.append(r)
        path = os.path.join(self.out_dir, "iterations.csv")
        with open(path + ".tmp", "w", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, fieldnames=self.CSV_FIELDS)
            w.writeheader()
            w.writerows(rows)
        os.replace(path + ".tmp", path)

    # --- 收尾与发布 ---
    def _best_round(self, last_k: int, stop_reason: str) -> tuple[int, dict]:
        """最终补丁取哪一轮的 P_j：收敛则取收敛轮；否则取失衡指数（NN）最低的非退化轮（并列取靠后者）。
        when=each 时已逐轮发布，不回退。注意各轮 Boss 与补丁都不同，跨轮指数只是粗略可比。"""
        idx = {}
        for j in range(1, last_k + 1):
            p = self._p(j, "converge.json")
            if os.path.isfile(p):
                c = read_json(p)
                idx[j] = (None if c.get("degenerate") else float(c["imbalance_nn"]))
        info = {"imbalance_nn_by_round": idx}
        if stop_reason == "converged" or self.cfg["ship"].get("when", "final") == "each":
            return last_k, info
        ok = {j: v for j, v in idx.items() if v is not None}
        if not ok:
            return last_k, info
        best = min(ok, key=lambda j: (ok[j], -j))
        return best, info

    def _finish(self, last_k: int, stop_reason: str | None) -> dict:
        if stop_reason is None:  # 理论上不会：最后一轮必然 stop
            stop_reason = "max_rounds"
        bk, info = self._best_round(last_k, stop_reason)
        pin = self._p(bk, "patch_in.json")
        fp = Patch.from_json(read_json(pin), rel(pin))
        final = {"stop_reason": stop_reason, "rounds_run": last_k, "best_round": bk,
                 "rolled_back_from_round": last_k if bk != last_k else None, **info,
                 "final_patch": {"version": fp.version, "name": fp.name,
                 "path": rel(pin), "n_params": len(fp.params)}, "data_source": DATA_SOURCE,
                 "ship": {"auto_ship": bool(self.cfg["ship"]["auto_ship"])}, "finished_at": dt.datetime.now().isoformat(timespec="seconds")}
        # 最终补丁若是某轮产出的（版本 > 起点），指向上一轮的 patch_out 文件
        st = read_json(os.path.join(self.out_dir, "state.json"))
        if fp.version > int(st.get("start_version", 6)):
            po = self._p(bk - 1, "patch_out.json")
            final["final_patch"]["path"] = rel(po) if os.path.isfile(po) else rel(pin)
            if self.cfg["ship"].get("when", "final") == "final":
                final["ship"].update(self._ship(final["final_patch"]["path"], fp.version))
        else:
            final["ship"]["result"] = "no_new_patch"
        write_json(os.path.join(self.out_dir, "final.json"), final)
        self.write_iterations()
        self.log("结束：%s；最终补丁 v%d（第 %d 轮 P_%d，%s）" % (stop_reason, fp.version, bk, bk, final["final_patch"]["path"]))
        return final

    def _ship(self, patch_path: str, version: int) -> dict:
        sc = self.cfg["ship"]
        if not sc.get("auto_ship"):
            self.log("auto_ship 关闭：补丁 v%d 只落盘，不推送、不内嵌" % version)
            return {"result": "disabled"}
        fz = effective_freeze(sc)
        if is_frozen(self.now(), fz):
            pend = {"patch": patch_path, "version": version, "reason": "冻结窗口（%s ～ %s），等人工发布" % (
                fz["start"], fz["end"]), "marked_at": self.now().isoformat(timespec="seconds")}
            write_json(os.path.join(self.out_dir, "PENDING_RELEASE.json"), pend)
            self.log("冻结窗口内：补丁 v%d 只落盘（PENDING_RELEASE.json），不推送" % version)
            return {"result": "deferred_frozen"}
        return self._do_ship(patch_path, version)

    def _do_ship(self, patch_path: str, version: int) -> dict:
        sc = self.cfg["ship"]
        if self.shipper is None or not sc.get("server"):
            raise SystemExit("auto_ship 需要 ship.server 与发布接口")
        with open(resolve(patch_path), "rb") as f:
            sha = hashlib.sha256(f.read()).hexdigest()
        sp = os.path.join(self.out_dir, "SHIPPED.json")
        if os.path.isfile(sp):
            done = read_json(sp)
            if done.get("sha256") == sha and int(done.get("version", -1)) == int(version):
                self.log("补丁 v%d（sha256 %s）已发布过，不重复推送/内嵌" % (version, sha[:12]))
                pend = os.path.join(self.out_dir, "PENDING_RELEASE.json")
                if os.path.isfile(pend):
                    os.remove(pend)
                return {"result": "already_shipped", "sha256": sha}
        res = {"push": self.shipper.push(patch_path, sc["server"])}
        if int(res["push"].get("returncode", 0)) != 0:
            res["result"] = "push_failed"  # 推送失败不内嵌，避免网页内嵌版本领先服务器
            write_json(os.path.join(self.out_dir, "PENDING_RELEASE.json"), {
                "patch": patch_path, "version": version, "reason": "推送失败，等人工处理后 --ship-pending 重试",
                "marked_at": self.now().isoformat(timespec="seconds")})
            self.log("推送失败，不内嵌：%s" % res["push"])
            return res
        res["embed"] = self.shipper.embed(patch_path)
        todo = os.path.join(self.out_dir, "TODO_REBUILD.txt")
        with open(todo, "w", encoding="utf-8", newline="\n") as f:
            f.write("补丁 v%d 已推送并写入 apps/web/src/content/patch.json（%s）。\n"
                    "迭代脚本不自己构建网页；请人工执行：npm run build、全套回归（含 bash .sprint-logs/check-golden.sh 保持 46/0）、"
                    "再发布单文件。\n" % (version, patch_path))
        res["result"] = "shipped"
        write_json(sp, {"version": int(version), "sha256": sha, "patch": patch_path,
                        "shipped_at": self.now().isoformat(timespec="seconds")})
        pend = os.path.join(self.out_dir, "PENDING_RELEASE.json")
        if os.path.isfile(pend):
            os.remove(pend)
        return res

    def ship_pending(self) -> dict:
        """冻结窗口结束后补发：读 PENDING_RELEASE.json；仍在冻结期或 auto_ship 关闭则不动。"""
        pend = os.path.join(self.out_dir, "PENDING_RELEASE.json")
        if not os.path.isfile(pend):
            return {"result": "nothing_pending"}
        if not self.cfg["ship"].get("auto_ship"):
            return {"result": "disabled"}
        if is_frozen(self.now(), effective_freeze(self.cfg["ship"])):
            return {"result": "still_frozen"}
        d = read_json(pend)
        return self._do_ship(d["patch"], int(d["version"]))


# ───────────────────────── 命令行 ─────────────────────────

def load_config(path: str | None, smoke: bool) -> dict:
    p = path or ("tools/balance/configs/adapt-smoke.json" if smoke else None)
    if not p:
        raise SystemExit("需要 --config（或 --smoke）")
    return deep_merge(DEFAULT_CFG, read_json(resolve(p)))


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="招数强度自适应迭代（适应→评估→搜索→留出→出补丁）")
    ap.add_argument("--config", help="自适应配置 JSON（tools/balance/configs/adapt-*.json）")
    ap.add_argument("--name", help="覆盖配置里的 name；运行目录 tools/balance/runs/adapt-<name>/")
    ap.add_argument("--resume", action="store_true", help="从已有运行目录继续（已完成的步骤不重做）")
    ap.add_argument("--smoke", action="store_true", help="极小冒烟：用 adapt-smoke.json（跳过适应训练、2 线程、极小规模）")
    ap.add_argument("--max-rounds", type=int)
    ap.add_argument("--ship-pending", action="store_true", help="冻结窗口结束后补发已接受但被冻结的补丁（需 auto_ship）")
    a = ap.parse_args(argv)
    utf8_stdout()
    cfg = load_config(a.config, a.smoke)
    if a.name:
        cfg["name"] = a.name
    if a.max_rounds:
        cfg["max_rounds"] = a.max_rounds
    from tools.balance.iterate_steps import RealShipper, RealSteps  # 延迟导入：测试不需要真实依赖
    out_dir = os.path.join("tools", "balance", "runs", "adapt-" + cfg["name"])
    runner = Runner(cfg, out_dir, RealSteps(cfg), RealShipper())
    if a.ship_pending:
        print(json.dumps(runner.ship_pending(), ensure_ascii=False))
        return 0
    final = runner.run(resume=a.resume)
    print(json.dumps(final, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
