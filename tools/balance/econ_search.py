"""经济系统 v2 参数搜索器（docs/final-sprint/economy-v2-plan.md §5 P2；公式与参数见 economy-v2-spec.md §2–§3、§10）。

数据口径：全部是 AI 虚拟玩家对局（danmaku_eval：casual/skilled 脚本 Boss × t0 脚本学生 / t1 内嵌模型学生），
不是真人数据；搜索结论只说明“这两个脚本 Boss 在这两个学生档位上”的表现。

做什么
- 基线：v7 补丁 docs/final-sprint/evidence/balance/v7/patch_v7.json 的全部 30 键（经 longrun.load_v7 校验费用
  35/54/13/82）。搜索变量叠加在它上面，未搜的键一律保持 v7 值。
- 搜索变量（默认 7 维 = 规划 §5 P2“4 个 α_i + cap + 相关强化幅度”；区间见 search_ranges()，写进 space.json）：
    econ.{ring,course,mine,shower}.escalation_permille  调参区间 0..150（sim --dump-params）
    econ.cost_cap_margin_permille                         调参区间 0..300
    perk.energy_regen.magnitude（「加课」）               0.10..0.30（v7 0.17；硬边界 0..1）
    perk.energy_max.magnitude（「扩招」）                 20..44（v7 32；硬边界 0..60）
  四招基础费默认冻结在 v7（35/54/13/82）。--search-costs 另加 {ring,course,mine,shower}.cost（v7 值 ±30%，向内取整，
  再夹到硬边界与 energy.max = 100），这**超出规划 P2 与规格 §10 的键集**，只作消融/扩展实验，结论须与冻结费用的
  运行对照、并经母代理确认后才能引用（否则分不清改善来自递增费还是逐招调价）。
  不搜学生参数（难度另行校准）。归一化、取整与夹紧复用 tools/balance/space.SearchSpace（对一份收窄了调参区间
  的参数表副本），优化器复用 search.py 的 CMA-ES 用法（cma 包、[0,1] 边界、state.pkl 存 es 与 numpy 随机状态）。
- 每个候选的评估：Boss 代理 {casual, skilled} × 学生档位 {t0, t1} 共 4 格，每格一次 danmaku_eval（复用
  longrun.run_cell，同一 C 核心），所有候选与基线共用同一组种子（公共随机数，默认 1..192）、同一 max_ticks
  （默认 36000 = 10 分钟：规格 §10 的顶格约束按 10 分钟定义；6 分钟下 t1 格的 P(击倒≥124) 几乎恒为 0，测不到）。
- v7 基线在同种子、同 max_ticks 下跑一次，缓存在运行目录 baseline.json（续跑时校验种子、max_ticks 与目标版本）。

目标函数 v2（越小越好；字典序：先满足硬约束，再比占比。每项与各格分量都写进 CSV 与 candidates.jsonl）
  记 d(s) = max(0, 0.20 − s) + max(0, s − 0.30)（到区间 [0.20, 0.30] 的距离），格 c ∈ 4 格，Δ 都是相对 v7 同格同种子：
  硬约束（任一违反 → 不可行；违反量 V 按各自容差归一化后求和）
    K1 每格击倒/局（截断局按截断时计）双侧：|kpg_c / kpg_v7,c − 1| ≤ tolK_c
    K2 四格平均的相对变化双侧：|mean_c(kpg_c / kpg_v7,c − 1)| ≤ tolKpool
    P  每格 P(死亡前击倒≥124) 删失下界双侧：|p_c − p_v7,c| ≤ tolP_c
    S  每格“顶格招数”中位 ≤ 2（规格 §10；“顶格招数”= 该局 first_saturated_tick ≥ 0 的招数）
    容差随样本量收紧：tolK_c = max(0.05, z·√2·sd_v7,c / (kpg_v7,c·√n))，tolKpool = max(0.05, z·√(Σ se_c²)/4)，
    tolP_c = max(0.05, z·√(2·p_v7,c(1−p_v7,c)/n))，z = 2（两独立样本差的标准误，未计公共随机数的正相关，偏保守）。
    双侧＝把 Boss 强度钉在 v7：P(GPA≥3.7) 的 40% 目标由学生难度另行校准（规划 §3），本搜索只改招式分布，
    既不许削弱（GPA 概率塌缩）也不许借降价/强化变强。
  软项（只在可行候选之间起作用）
    share = Σ_c [ Σ_招 d(use_share)²  +  0.3 × Σ_招 d(energy_share)² ]
    guard = Σ_c [ max(0, idle_c − idle_v7,c − 0.05)² + max(0, noen_c − noen_v7,c − 0.05)²
                  + max(0, (1 − cpm_c/cpm_v7,c) − 0.50)² + max(0, (1 − epm_c/epm_v7,c) − 0.15)² ]
      idle = 满能量空转 tick 比例；noen = no_energy 拒绝 / 全部出招请求；cpm = 被接受出招/分钟；epm = 实付能量/分钟。
      脚本 Boss 修过 C8 后满能量必出招、也从不请求付不起的招（规格 §14.6），idle/noen 两项对它基本不会触发；
      “几乎不出招”靠 cpm/epm 两项与 K1/K2 抓。cpm 容差取 0.50：四招各 25% 时仅因招式结构平均费用就从 v7 的约 30
      升到 46（约 −35% 出招数），不算退化；epm 是能量吞吐，与招式结构无关，容差 0.15。
  total = 可行：1.0 × share + 10.0 × guard（上界 4×1.3×0.61 + 10×16 ≈ 163）
          不可行：200 + 10 × V + 可行式（恒大于任何可行候选；V < 80 前不触顶 999；评估失败 1000）
  merged_objective() 校验“可行式上界 < 200”，保证字典序。权重与容差写进 config.used.json（objective.version = 2）。
  已知下限（不是 bug，报告须写明）：脚本 Boss 下金矿次数占比在全部搜索区间（含 --search-costs 的角点）实测
  0.35–0.46（64 种子角点探针），四招全部进带不可达，share 有正的下限；且把次数推向课表/淋浴的角点击倒/局下降
  40–50%，会被 K1/K2/P 判为不可行——可行域内可达的 share 下限须由实际搜索给出，不能先验假定。
  诊断（不进目标）：每分钟击倒 kpm 与相对 v7 的下降、平均/中位存活秒、封顶饱和 sat（被接受时已顶格的出招 / 被接受出招）、
  每招平均实付 = 能量 / 接受次数、P(≥124) 删失上界。

产物（--out 目录）
  config.used.json  种子、max_ticks、搜索键、CMA 设置、目标配置、可执行文件 sha256、v7 来源
  param_table.json  sim --dump-params 快照       space.json  搜索键、区间、步长、v7 基线
  baseline.json     v7 基线 4 格指标             log.csv     每个候选一行（参数、可行性、各项、各格诊断）
  candidates.jsonl  完整记录（续跑缓存）         state.pkl   CMA-ES 状态 + numpy 随机状态
  top.json          前 3 名（另导出 top-<k>.patch.json；标注是否可行）

续跑：CMA 设置（popsize/sigma0/seed）、搜索键、种子、max_ticks 与目标版本一律取运行目录记录值；命令行显式给出且
不同就报错。state.pkl 丢失时从头重放 CMA，已记录的 (代, 序号) 必须与重放出的参数指纹一致，否则报错。

用法（工作树根，D:/ustc-danmaku/.venv/Scripts/python.exe）：
    python -m tools.balance.econ_search --smoke                          # 2 代 × 4 个体 × 32 种子 × 10 分钟，全链路冒烟
    python -m tools.balance.econ_search --out tools/balance/runs/econ-search-01 --generations 20 --popsize 10 \\
        --seeds 192 --threads 16 --max-minutes 120
    python -m tools.balance.econ_search --out tools/balance/runs/econ-search-01 --resume --generations 30
    python -m tools.balance.econ_search --out tools/balance/runs/econ-search-costs --search-costs ...  # 消融，见上
"""
from __future__ import annotations

import argparse
import copy
import csv
import json
import math
import os
import pickle
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Sequence

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance import longrun as lr  # noqa: E402
from tools.balance.common import (PATTERNS, canonical_params_key, file_sha256, read_json, rel, resolve,  # noqa: E402
                                  utf8_stdout, write_json)
from tools.balance.evaluate import DEFAULT_EVAL_EXE  # noqa: E402
from tools.balance.space import SearchSpace, load_param_table, table_by_key  # noqa: E402

DATA_SOURCE = "AI virtual players (danmaku_eval: casual/skilled script Boss x t0 script / t1 model students), not human data"
SEARCH_PROXIES = ("casual", "skilled")
SEARCH_TIERS = ("t0", "t1")
CELLS = tuple((px, t) for px in SEARCH_PROXIES for t in SEARCH_TIERS)
ECON_KEYS = tuple("econ.%s.escalation_permille" % p for p in PATTERNS) + ("econ.cost_cap_margin_permille",)
COST_KEYS = tuple("%s.cost" % p for p in PATTERNS)
PERK_KEYS = ("perk.energy_regen.magnitude", "perk.energy_max.magnitude")
SEARCH_KEYS = ECON_KEYS + PERK_KEYS            # 规划 P2 的键集（默认）
SEARCH_KEYS_WITH_COSTS = ECON_KEYS + COST_KEYS + PERK_KEYS  # --search-costs（超出 P2 范围的消融）
COST_REL = 0.30
PERK_RANGES = {"perk.energy_regen.magnitude": (0.10, 0.30), "perk.energy_max.magnitude": (20.0, 44.0)}

OBJECTIVE_VERSION = 2
SHARE_BAND = (0.20, 0.30)
DEFAULT_OBJECTIVE = {
    "version": OBJECTIVE_VERSION,
    "share_band": list(SHARE_BAND),
    "energy_share_factor": 0.3,         # 能量占比项相对次数占比项的系数
    # 硬约束（双侧，相对 v7 同格同种子）；容差 = max(下列下限, noise_z × 两独立样本差的标准误)
    "kills_per_game_tolerance": 0.05,   # K1 每格击倒/局相对变化
    "pooled_kills_tolerance": 0.05,     # K2 四格平均相对变化
    "p37_tolerance": 0.05,              # P  每格 P(≥124) 删失下界的绝对变化
    "noise_z": 2.0,
    "sat_patterns_median_max": 2,       # S  规格 §10：顶格招数中位 ≤ 2
    # 软护栏
    "idle_tolerance": 0.05,             # 满能量空转比例比 v7 高出不超过 5 个百分点不罚
    "no_energy_tolerance": 0.05,        # no_energy 拒绝率比 v7 高出不超过 5 个百分点不罚
    "casts_per_min_drop_tolerance": 0.50,
    "energy_per_min_drop_tolerance": 0.15,
    "weights": {"share": 1.0, "guard": 10.0, "violation": 10.0},
    "infeasible_offset": 200.0,
}
TERMS = ("share", "guard", "violation")
GUARD_PARTS = ("guard_idle", "guard_no_energy", "guard_casts", "guard_energy")
FAIL_OBJECTIVE = 1000.0
INFEASIBLE_CAP = FAIL_OBJECTIVE - 1.0
DEFAULT_SEEDS = 192
DEFAULT_MAX_TICKS = 36000
SPEC_SAT_TICKS = 36000  # 规格 §10 “10 分钟内”
DEFAULT_OUT = "tools/balance/runs/econ-search"
SMOKE_OUT = "tools/balance/runs/econ-search-smoke"
MAX_THREADS_HINT = 16
SHARE_FLOOR_NOTE = ("脚本 Boss 下金矿次数占比在全部搜索区间（含 --search-costs 角点）实测 0.35–0.46（64 种子角点探针），"
                    "四招全部进 [20%,30%] 不可达，share 有正的下限；可行域（Boss 强度钉在 v7）内的可达下限以本次搜索结果为准。")


# ---------------------------------------------------------------- 搜索空间

def search_ranges(table: dict, base: dict, keys: Sequence[str] = SEARCH_KEYS) -> dict:
    """每个搜索键的 [lo, hi]（写进收窄后参数表的 tune_min/tune_max）。全部落在硬边界内。"""
    by = table_by_key(table)
    e_max = float(base.get("energy.max", by["energy.max"]["default"]))
    out = {}
    for k in keys:
        if k in ECON_KEYS:
            out[k] = (float(by[k]["tune_min"]), float(by[k]["tune_max"]))
        elif k in COST_KEYS:
            v = float(base[k])
            lo = max(math.ceil(v * (1 - COST_REL) - 1e-9), float(by[k]["hard_min"]))
            hi = min(math.floor(v * (1 + COST_REL) + 1e-9), float(by[k]["hard_max"]), e_max)
            out[k] = (float(lo), float(hi))
        elif k in PERK_RANGES:
            lo, hi = PERK_RANGES[k]
            out[k] = (max(lo, float(by[k]["hard_min"])), min(hi, float(by[k]["hard_max"])))
        else:
            raise KeyError("不是经济搜索键：%s" % k)
    for k, (lo, hi) in out.items():
        b = float(base.get(k, by[k]["default"]))
        if not (lo <= b <= hi) or not (lo < hi):
            raise ValueError("搜索区间 %s = [%g, %g] 不含基线值 %g 或退化" % (k, lo, hi, b))
    return out


def narrowed_table(table: dict, ranges: dict) -> dict:
    t = copy.deepcopy(table)
    for p in t["params"]:
        if p["key"] in ranges:
            p["tune_min"], p["tune_max"] = ranges[p["key"]]
    return t


def make_space(table: dict, base: dict, keys: Sequence[str] = SEARCH_KEYS) -> tuple[SearchSpace, dict]:
    ranges = search_ranges(table, base, keys)
    return SearchSpace(narrowed_table(table, ranges), list(keys), dict(base)), ranges


# ---------------------------------------------------------------- 单格指标与目标

def band_dist(s: float, band: Sequence[float] = SHARE_BAND) -> float:
    return max(0.0, float(band[0]) - s) + max(0.0, s - float(band[1]))


def cell_metrics(cell: dict) -> dict:
    """longrun.run_cell 的结果 → 本搜索用的单格指标（只用计数，任意格可精确重算）。"""
    games = cell["games"]
    n = len(games)
    s = lr.summarize(games, cell["max_ticks"])
    acc = [s["patterns"][p]["accepted"] for p in PATTERNS]
    en = [s["patterns"][p]["energy_spent"] for p in PATTERNS]
    rej_all = sum(s["patterns"][p]["rejected"][r] for p in PATTERNS for r in lr.REJECT_REASONS)
    rej_ne = sum(s["patterns"][p]["rejected"]["no_energy"] for p in PATTERNS)
    attempts = sum(acc) + rej_all
    has_sat = n > 0 and all("saturated" in g for g in games)
    sat = [sum(g["saturated"][i] for g in games) for i in range(4)] if has_sat else None
    sat_pats = sorted(sum(1 for t in g["first_saturated_tick"] if t >= 0) for g in games) if has_sat else None
    uses_ok = all(g["uses"] == g["accepted"] for g in games) if has_sat else None
    kills = [g["kills"] for g in games]
    kpg = sum(kills) / n if n else 0.0
    minutes = s["game_seconds_total"] / 60.0
    p37 = s["p_gpa37"]
    return {
        "games": n, "boss_dead": s["boss_dead"], "truncated": s["truncated"],
        "use_share": [s["patterns"][p]["use_share"] for p in PATTERNS],
        "energy_share": [s["patterns"][p]["energy_share"] for p in PATTERNS],
        "accepted": acc, "energy": en,
        "avg_paid": [e / a if a else float("nan") for e, a in zip(en, acc)],
        "kills_per_min": s["kills_per_min"], "kills_total": s["kills"]["total"], "kills_median": s["kills"]["median"],
        "kills_per_game": kpg,
        "kills_sd": math.sqrt(sum((k - kpg) ** 2 for k in kills) / n) if n else 0.0,  # 逐局总体标准差
        "casts_per_min": sum(acc) / minutes if minutes > 0 else 0.0,
        "energy_per_min": sum(en) / minutes if minutes > 0 else 0.0,
        "survival_mean_sec": s["survival_sec"]["mean"], "survival_median_sec": s["survival_sec"]["median"],
        "idle_ratio": float(cell.get("energy_full_idle_ratio", float("nan"))),
        "no_energy_rate": rej_ne / attempts if attempts else 0.0,
        "reject_rate": rej_all / attempts if attempts else 0.0,
        "saturated": sat,
        "sat_share": (sum(sat) / sum(acc) if sum(acc) else 0.0) if has_sat else float("nan"),
        "sat_patterns_median": lr.median(sat_pats) if has_sat else float("nan"),
        "uses_equal_accepted": uses_ok,
        "p_gpa37_lower": p37["bounds"]["lower"], "p_gpa37_upper": p37["bounds"]["upper"],
        "config_hash": cell.get("config_hash"),
    }


def merged_objective(cfg: dict | None) -> dict:
    out = copy.deepcopy(DEFAULT_OBJECTIVE)
    for k, v in (cfg or {}).items():
        if k == "weights":
            out["weights"].update(v)
        else:
            out[k] = v
    if int(out.get("version", 0)) != OBJECTIVE_VERSION:
        raise ValueError("目标函数版本 %s ≠ %d（旧运行目录不可续跑，换 --out）" % (out.get("version"), OBJECTIVE_VERSION))
    lo, hi = (float(x) for x in out["share_band"])
    if not 0.0 <= lo <= hi <= 1.0:
        raise ValueError("share_band 不合法：%s" % out["share_band"])
    if float(out["infeasible_offset"]) <= feasible_upper_bound(out):
        raise ValueError("infeasible_offset %.3f 不大于可行式上界 %.3f，字典序失效" % (
            float(out["infeasible_offset"]), feasible_upper_bound(out)))
    return out


def feasible_upper_bound(c: dict) -> float:
    """可行式（share + guard 加权）的上界：share 的每格最大值在单纯形顶点（一招 100%）取得；guard 每格 4 项各 < 1。"""
    lo, hi = (float(x) for x in c["share_band"])
    max_sq = band_dist(1.0, (lo, hi)) ** 2 + 3 * band_dist(0.0, (lo, hi)) ** 2  # 凸函数在单纯形上的最大值在顶点
    w = c["weights"]
    share_max = len(CELLS) * (1.0 + float(c["energy_share_factor"])) * max_sq
    return float(w.get("share", 0.0)) * share_max + float(w.get("guard", 0.0)) * len(CELLS) * len(GUARD_PARTS)


def _rel_change(x: float, b: float) -> float:
    if b > 0:
        return x / b - 1.0
    return 0.0 if x == 0 else 1.0


def _excess(delta: float, tol: float) -> float:
    """双侧超出量，按容差归一化。"""
    return max(0.0, abs(delta) - tol) / tol if tol > 0 else (0.0 if delta == 0 else 1.0)


def compute_objective(cells: dict, base_cells: dict, cfg: dict | None = None) -> dict:
    """cells / base_cells：{"casual/t0": cell_metrics(...), …}。返回 {total, feasible, violation, terms, weighted,
    constraints, by_cell}。base_cells 必须与 cells 同种子、同 max_ticks。"""
    c = merged_objective(cfg)
    band, f_en, w, z = c["share_band"], float(c["energy_share_factor"]), c["weights"], float(c["noise_z"])
    terms = {k: 0.0 for k in TERMS}
    by_cell = {}
    k_deltas, k_se2 = [], []
    for name in sorted(cells):
        m, b = cells[name], base_cells[name]
        n = min(int(m["games"]), int(b["games"]))
        su = sum(band_dist(x, band) ** 2 for x in m["use_share"])
        se = sum(band_dist(x, band) ** 2 for x in m["energy_share"])
        # K1 击倒/局（双侧）
        kb = float(b["kills_per_game"])
        dk = _rel_change(float(m["kills_per_game"]), kb)
        se_k = math.sqrt(2.0) * float(b["kills_sd"]) / (kb * math.sqrt(n)) if kb > 0 and n > 0 else 0.0
        tol_k = max(float(c["kills_per_game_tolerance"]), z * se_k)
        vk = _excess(dk, tol_k)
        k_deltas.append(dk)
        k_se2.append(se_k ** 2)
        # P  P(≥124) 删失下界（双侧，绝对）
        pb = float(b["p_gpa37_lower"])
        dp = float(m["p_gpa37_lower"]) - pb
        tol_p = max(float(c["p37_tolerance"]), z * math.sqrt(2.0 * pb * (1.0 - pb) / n) if n > 0 else 0.0)
        vp = _excess(dp, tol_p)
        # S  顶格招数中位
        sm = float(m["sat_patterns_median"])
        if math.isnan(sm):
            raise ValueError("%s 缺逐局 saturated/first_saturated_tick（danmaku_eval 过旧）" % name)
        vs = max(0.0, sm - float(c["sat_patterns_median_max"]))
        # 软护栏
        idle_d = float(m["idle_ratio"]) - float(b["idle_ratio"])
        ne_d = float(m["no_energy_rate"]) - float(b["no_energy_rate"])
        cpm_drop = -_rel_change(float(m["casts_per_min"]), float(b["casts_per_min"]))
        epm_drop = -_rel_change(float(m["energy_per_min"]), float(b["energy_per_min"]))
        gi = max(0.0, idle_d - float(c["idle_tolerance"])) ** 2 if not math.isnan(idle_d) else 0.0
        gn = max(0.0, ne_d - float(c["no_energy_tolerance"])) ** 2
        gc = min(1.0, max(0.0, cpm_drop - float(c["casts_per_min_drop_tolerance"]))) ** 2
        ge = min(1.0, max(0.0, epm_drop - float(c["energy_per_min_drop_tolerance"]))) ** 2
        kpm_b = float(b["kills_per_min"])
        by_cell[name] = {
            "share_use": su, "share_energy": se, "share": su + f_en * se,
            "kills_per_game_delta": dk, "kills_per_game_tol": tol_k, "viol_kills": vk,
            "p37_delta": dp, "p37_tol": tol_p, "viol_p37": vp,
            "sat_patterns_median": sm, "viol_sat": vs,
            "violation": vk + vp + vs,
            "idle_delta": idle_d, "no_energy_delta": ne_d, "casts_per_min_drop": cpm_drop,
            "energy_per_min_drop": epm_drop,
            "guard_idle": gi, "guard_no_energy": gn, "guard_casts": gc, "guard_energy": ge,
            "guard": gi + gn + gc + ge,
            # 诊断（不进目标）
            "kpm_drop": 1.0 - float(m["kills_per_min"]) / kpm_b if kpm_b > 0 else 0.0,
            "survival_mean_delta": _rel_change(float(m["survival_mean_sec"]), float(b["survival_mean_sec"])),
        }
        terms["share"] += su + f_en * se
        terms["guard"] += gi + gn + gc + ge
        terms["violation"] += vk + vp + vs
    pooled = sum(k_deltas) / len(k_deltas) if k_deltas else 0.0
    tol_pool = max(float(c["pooled_kills_tolerance"]),
                   z * math.sqrt(sum(k_se2)) / len(k_se2) if k_se2 else 0.0)
    v_pool = _excess(pooled, tol_pool)
    terms["violation"] += v_pool
    feasible = terms["violation"] <= 1e-12
    weighted = {"share": float(w.get("share", 0.0)) * terms["share"],
                "guard": float(w.get("guard", 0.0)) * terms["guard"], "violation": 0.0}
    if not feasible:
        weighted["violation"] = float(c["infeasible_offset"]) + float(w.get("violation", 0.0)) * terms["violation"]
    total = float(sum(weighted.values()))
    if not feasible:
        total = min(total, INFEASIBLE_CAP)
    return {"total": total, "feasible": feasible, "violation": terms["violation"], "terms": terms,
            "weighted": weighted,
            "constraints": {"pooled_kills_delta": pooled, "pooled_kills_tol": tol_pool, "viol_pooled_kills": v_pool},
            "by_cell": by_cell}


# ---------------------------------------------------------------- 评估

class Evaluator:
    def __init__(self, seeds: Sequence[int], max_ticks: int, threads: int, per_job: int, eval_exe: str,
                 patch_version: int | None):
        self.seeds = [int(s) for s in seeds]
        self.max_ticks = int(max_ticks)
        self.threads = max(1, int(threads))
        self.per_job = max(1, min(int(per_job), self.threads))
        self.workers = max(1, self.threads // self.per_job)
        self.eval_exe = eval_exe
        self.patch_version = patch_version
        self.tier_specs = {t.name: t for t in lr.tier_specs(SEARCH_TIERS)}

    def _cell(self, params: dict, proxy: str, tier: str) -> dict:
        c = lr.run_cell(params, self.patch_version, proxy, self.tier_specs[tier], self.seeds, self.max_ticks,
                        self.per_job, self.eval_exe)
        if not all("saturated" in g and "first_saturated_tick" in g for g in c["games"]):
            raise RuntimeError("danmaku_eval 输出缺逐局 saturated/first_saturated_tick：bash tools/train/env/build.sh 重建")
        return {"metrics": cell_metrics(c), "wall_sec": c["wall_sec"]}

    def evaluate_many(self, param_list: Sequence[dict]) -> list[dict]:
        """多个候选 × 4 格一起排进线程池（每个 danmaku_eval 进程 per_job 线程，同时 workers 个进程）。
        结果与线程数无关（longrun --selftest 与 test_econ_search 验证逐位相同）。"""
        jobs = [(i, px, t) for i in range(len(param_list)) for px, t in CELLS]
        out: list[dict] = [{"cells": {}, "error": "", "wall_sec": 0.0} for _ in param_list]

        def run(job):
            i, px, t = job
            try:
                return job, self._cell(param_list[i], px, t), ""
            except (SystemExit, Exception) as e:  # danmaku_eval 拒绝参数等：记为失败候选，不中断搜索
                return job, None, "%s/%s: %s" % (px, t, e)

        if self.workers == 1:
            results = [run(j) for j in jobs]
        else:
            with ThreadPoolExecutor(max_workers=self.workers) as ex:
                results = list(ex.map(run, jobs))
        for (i, px, t), res, err in results:
            if err:
                out[i]["error"] = (out[i]["error"] + "; " if out[i]["error"] else "") + err
            else:
                out[i]["cells"]["%s/%s" % (px, t)] = res["metrics"]
                out[i]["wall_sec"] += res["wall_sec"]
        return out


# ---------------------------------------------------------------- 记录

def cell_names() -> list[str]:
    return ["%s/%s" % c for c in CELLS]


CELL_CSV = (  # (列后缀, 来源, 键, 小数位)；来源 m = cell_metrics，o = objective.by_cell
    ("kpg", "m", "kills_per_game", 2), ("kpg_delta", "o", "kills_per_game_delta", 4),
    ("kpg_tol", "o", "kills_per_game_tol", 4), ("p37_lo", "m", "p_gpa37_lower", 4), ("p37_delta", "o", "p37_delta", 4),
    ("p37_tol", "o", "p37_tol", 4), ("sat_med", "m", "sat_patterns_median", 2), ("sat_share", "m", "sat_share", 4),
    ("viol", "o", "violation", 4), ("cpm", "m", "casts_per_min", 3), ("cpm_drop", "o", "casts_per_min_drop", 4),
    ("epm", "m", "energy_per_min", 2), ("epm_drop", "o", "energy_per_min_drop", 4),
    ("idle", "m", "idle_ratio", 4), ("no_energy", "m", "no_energy_rate", 4),
    ("surv_mean", "m", "survival_mean_sec", 1), ("surv_delta", "o", "survival_mean_delta", 4),
    ("kpm", "m", "kills_per_min", 3), ("kpm_drop", "o", "kpm_drop", 4),
)


def csv_fields(keys: Sequence[str] = SEARCH_KEYS) -> list[str]:
    f = ["gen", "idx", "kind", "cached", "params_key", "total", "feasible", "violation"] + list(TERMS)
    f += ["w_" + k for k in TERMS] + ["pooled_kpg_delta", "pooled_kpg_tol"]
    f += list(keys)
    for name in cell_names():
        tag = name.replace("/", "_")
        f += ["%s_use_%s" % (tag, p) for p in PATTERNS] + ["%s_en_%s" % (tag, p) for p in PATTERNS]
        f += ["%s_%s" % (tag, col) for col, _, _, _ in CELL_CSV]
    f += ["sim_wall_s", "elapsed_s", "error"]
    return f


def csv_row(rec: dict, keys: Sequence[str] = SEARCH_KEYS) -> dict:
    o = rec.get("objective") or {}
    row = {"gen": rec["gen"], "idx": rec["idx"], "kind": rec["kind"], "cached": int(bool(rec.get("cached"))),
           "params_key": rec["params_key"], "total": round(o.get("total", FAIL_OBJECTIVE), 6),
           "feasible": int(bool(o.get("feasible"))) if o.get("terms") else "",
           "violation": round(o["violation"], 6) if o.get("terms") else ""}
    for k in TERMS:
        row[k] = round(o["terms"][k], 6) if o.get("terms") else ""
        row["w_" + k] = round(o["weighted"][k], 6) if o.get("weighted") else ""
    cons = o.get("constraints") or {}
    row["pooled_kpg_delta"] = round(cons["pooled_kills_delta"], 4) if cons else ""
    row["pooled_kpg_tol"] = round(cons["pooled_kills_tol"], 4) if cons else ""
    for k in keys:
        row[k] = rec["search_values"].get(k, "")
    for name in cell_names():
        tag = name.replace("/", "_")
        m = (rec.get("cells") or {}).get(name)
        bc = (o.get("by_cell") or {}).get(name)
        for i, p in enumerate(PATTERNS):
            row["%s_use_%s" % (tag, p)] = round(m["use_share"][i], 4) if m else ""
            row["%s_en_%s" % (tag, p)] = round(m["energy_share"][i], 4) if m else ""
        for col, src, key, nd in CELL_CSV:
            d = m if src == "m" else bc
            row["%s_%s" % (tag, col)] = round(float(d[key]), nd) if d else ""
    row["sim_wall_s"] = round(rec.get("wall_sec", 0.0), 2)
    row["elapsed_s"] = round(rec.get("elapsed", 0.0), 2)
    row["error"] = rec.get("error", "")
    return row


class Log:
    def __init__(self, run_dir: str, keys: Sequence[str] = SEARCH_KEYS):
        self.csv_path = os.path.join(run_dir, "log.csv")
        self.jsonl_path = os.path.join(run_dir, "candidates.jsonl")
        self.keys = list(keys)
        self.fields = csv_fields(self.keys)

    def write(self, rec: dict) -> None:
        new = not os.path.isfile(self.csv_path)
        with open(self.csv_path, "a", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, fieldnames=self.fields)
            if new:
                w.writeheader()
            w.writerow(csv_row(rec, self.keys))
        with open(self.jsonl_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False, sort_keys=True) + "\n")

    def records(self) -> list[dict]:
        if not os.path.isfile(self.jsonl_path):
            return []
        with open(self.jsonl_path, "r", encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]


def make_record(gen: int, idx: int, kind: str, params: dict, search_values: dict, ev: dict, base_cells: dict | None,
                obj_cfg: dict, elapsed: float) -> dict:
    if ev["error"] or base_cells is None and kind != "baseline":
        objective = {"total": FAIL_OBJECTIVE, "feasible": False, "violation": float("nan"), "terms": {},
                     "weighted": {}, "constraints": {}, "by_cell": {}}
    else:
        objective = compute_objective(ev["cells"], base_cells if base_cells is not None else ev["cells"], obj_cfg)
    return {"gen": gen, "idx": idx, "kind": kind, "params_key": canonical_params_key(params), "params": params,
            "search_values": search_values, "objective": objective, "cells": ev["cells"], "error": ev["error"],
            "wall_sec": ev["wall_sec"], "elapsed": elapsed, "data_source": DATA_SOURCE}


def top_records(records: list[dict], n: int) -> list[dict]:
    seen, out = set(), []
    for r in sorted((r for r in records if r["kind"] == "cma" and not r.get("error")),
                    key=lambda r: (r["objective"]["total"], r["gen"], r["idx"])):
        if r["params_key"] in seen:
            continue
        seen.add(r["params_key"])
        out.append(r)
        if len(out) >= n:
            break
    return out


def patch_doc(rec: dict, rank: int, run_dir: str, seeds: Sequence[int], max_ticks: int) -> dict:
    """导出为补丁格式（longrun.py --params ... --no-cost-check 可直接复评 10 分钟）。未发布、未复评的草稿。"""
    feas = "可行" if rec["objective"].get("feasible") else "不可行（违反 Boss 强度/顶格约束）"
    return {"version": 8, "name": "经济 v2 搜索候选 #%d（草稿，%s，未复评、未发布）" % (rank, feas),
            "notes": "由 tools/balance/econ_search.py 产出（%s，第 %d 代 #%d，搜索种子 %d..%d、max_ticks %d，目标 v%d）。"
                     "AI 虚拟玩家对局数据，不是真人数据；须用 10 分钟、另一组种子复评后才能作结论。" % (
                         rel(run_dir), rec["gen"], rec["idx"], seeds[0], seeds[-1], max_ticks, OBJECTIVE_VERSION),
            "params": [[k, v] for k, v in sorted(rec["params"].items())],
            "source": "econ-search:cma-es"}


# ---------------------------------------------------------------- 主程序

def _check_resume_value(name: str, cli_value, recorded) -> None:
    if cli_value is not None and cli_value != recorded:
        raise SystemExit("续跑时 --%s=%s 与运行目录记录的 %s 不同（续跑一律沿用记录值；要改请换 --out）" % (
            name.replace("_", "-"), cli_value, recorded))


def build_or_load_config(a, run_dir: str, cli: dict) -> dict:
    """cli：命令行显式给出的值（未给为 None，--smoke 默认值不算显式）。"""
    cfg_path = os.path.join(run_dir, "config.used.json")
    if a.resume and os.path.isfile(cfg_path):
        cfg = read_json(cfg_path)
        if int((cfg.get("objective") or {}).get("version", 0)) != OBJECTIVE_VERSION or "search_keys" not in cfg:
            raise SystemExit("运行目录由旧版目标函数（v%s）产生，不可续跑；换 --out 重跑" % (
                (cfg.get("objective") or {}).get("version", 1)))
        for k in ("seeds", "max_ticks"):
            _check_resume_value(k, cli[k], cfg[k])
        for k in ("popsize", "sigma0", "seed"):
            _check_resume_value(k, cli[k], cfg["search"][k])
        _check_resume_value("search_costs", cli["search_costs"], bool(cfg["search_costs"]))
        if file_sha256(resolve(cfg["eval_exe"])) != cfg["eval_exe_sha256"]:
            raise SystemExit("danmaku_eval 可执行文件与运行目录记录的 sha256 不同，续跑结果不可比；换 --out 重跑")
        return cfg
    if os.path.isfile(os.path.join(run_dir, "log.csv")):
        raise SystemExit("运行目录已有 log.csv；续跑请加 --resume，或换一个 --out")
    params, pinfo = lr.load_v7(a.base)
    search_costs = bool(cli["search_costs"])
    cfg = {
        "data_source": DATA_SOURCE,
        "plan": "docs/final-sprint/economy-v2-plan.md §5 P2；docs/final-sprint/economy-v2-spec.md §10",
        "base": pinfo, "base_params": params,
        "patch_version": pinfo["version"] if pinfo["version"] and pinfo["version"] >= 7 else None,
        "seeds": a.seeds if a.seeds is not None else DEFAULT_SEEDS, "first_seed": 1,
        "max_ticks": a.max_ticks if a.max_ticks is not None else DEFAULT_MAX_TICKS,
        "proxies": list(SEARCH_PROXIES), "tiers": list(SEARCH_TIERS),
        "search_costs": search_costs,
        "search_keys": list(SEARCH_KEYS_WITH_COSTS if search_costs else SEARCH_KEYS),
        "search_keys_note": ("含四招基础费：超出规划 P2/规格 §10 键集的消融实验，须与冻结费用的运行对照并经确认"
                             if search_costs else "规划 P2 键集：4 个 α + 封顶余量 + 加课/扩招幅度；四招基础费冻结在 v7"),
        "eval_exe": rel(resolve(a.eval_exe)), "eval_exe_sha256": file_sha256(resolve(a.eval_exe)),
        "objective": merged_objective(None),
        "search": {"popsize": a.popsize if a.popsize is not None else 10,
                   "sigma0": a.sigma0 if a.sigma0 is not None else 0.25,
                   "seed": a.seed if a.seed is not None else 1},
        "smoke": bool(a.smoke),
    }
    return cfg


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="经济系统 v2 参数搜索（CMA-ES；AI 虚拟玩家对局，不是真人数据）")
    ap.add_argument("--out", help="运行目录（默认 %s；--smoke 默认 %s）" % (DEFAULT_OUT, SMOKE_OUT))
    ap.add_argument("--generations", type=int, help="总代数（续跑时为累计目标；默认 20，--smoke 为 2）")
    ap.add_argument("--popsize", type=int, help="每代个体数（默认 10，--smoke 为 4；续跑沿用记录值）")
    ap.add_argument("--seeds", type=int, help="种子数 N，使用 1..N（默认 %d，--smoke 为 32）" % DEFAULT_SEEDS)
    ap.add_argument("--max-ticks", type=int, help="每局 tick 上限（默认 %d = 10 分钟）" % DEFAULT_MAX_TICKS)
    ap.add_argument("--threads", type=int, default=16, help="总线程（默认 16；本机并行代理时不要超过 16）")
    ap.add_argument("--per-job-threads", type=int, default=4, help="每个 danmaku_eval 进程的 OpenMP 线程（默认 4）")
    ap.add_argument("--resume", action="store_true", help="从运行目录续跑（state.pkl + candidates.jsonl 缓存）")
    ap.add_argument("--max-minutes", type=float, default=0.0, help="墙钟到时在当前代结束后停止（0 = 不限）")
    ap.add_argument("--smoke", action="store_true", help="冒烟：2 代 × 4 个体 × 32 种子（显式给出的参数优先）")
    ap.add_argument("--search-costs", action="store_true", default=None,
                    help="另搜四招基础费 ±30%%（超出规划 P2 键集的消融实验；默认冻结在 v7）")
    ap.add_argument("--sigma0", type=float, help="CMA-ES 初始步长（默认 0.25；续跑沿用记录值）")
    ap.add_argument("--seed", type=int, help="CMA-ES 随机种子（默认 1；续跑沿用记录值）")
    ap.add_argument("--top", type=int, default=3)
    ap.add_argument("--base", default=lr.DEFAULT_PATCH, help="基线补丁（默认 v7；会校验费用 35/54/13/82）")
    ap.add_argument("--param-table", help="参数表 JSON（默认现场运行 sim --dump-params）")
    ap.add_argument("--eval-exe", default=DEFAULT_EVAL_EXE)
    a = ap.parse_args(argv)
    utf8_stdout()
    import cma

    cli = {"seeds": a.seeds, "max_ticks": a.max_ticks, "popsize": a.popsize, "sigma0": a.sigma0, "seed": a.seed,
           "search_costs": a.search_costs}
    run_dir = resolve(a.out or (SMOKE_OUT if a.smoke else DEFAULT_OUT))
    os.makedirs(run_dir, exist_ok=True)
    resuming = a.resume and os.path.isfile(os.path.join(run_dir, "config.used.json"))
    if a.smoke and not resuming:  # 续跑一律沿用记录值，--smoke 的默认值不覆盖
        a.popsize = a.popsize if a.popsize is not None else 4
        a.seeds = a.seeds if a.seeds is not None else 32
    if a.smoke:
        a.generations = a.generations if a.generations is not None else 2
    gens = a.generations if a.generations is not None else 20
    if a.threads > MAX_THREADS_HINT:
        print("提示：--threads %d > %d；本机有其他代理在跑时请不要超过 %d" % (a.threads, MAX_THREADS_HINT, MAX_THREADS_HINT))
    if not os.path.isfile(resolve(a.eval_exe)):
        raise SystemExit("找不到 %s：先 bash tools/train/env/build.sh" % a.eval_exe)

    cfg = build_or_load_config(a, run_dir, cli)
    if a.resume and os.path.isfile(os.path.join(run_dir, "param_table.json")):
        table = read_json(os.path.join(run_dir, "param_table.json"))
    else:
        table = load_param_table(a.param_table)
    base = {k: float(v) for k, v in cfg["base_params"].items()}
    keys = list(cfg["search_keys"])
    space, ranges = make_space(table, base, keys)
    v7_params = dict(cfg["base_params"])
    if canonical_params_key(space.full_params(space.x0())) != canonical_params_key(v7_params):
        raise SystemExit("搜索空间起点解码后与 v7 参数不一致（取整/夹紧问题）")
    seeds = list(range(int(cfg["first_seed"]), int(cfg["first_seed"]) + int(cfg["seeds"])))
    max_ticks = int(cfg["max_ticks"])
    obj_cfg = cfg["objective"]
    merged_objective(obj_cfg)  # 校验版本与字典序上界
    cfg["_cma_version"] = cma.__version__
    cfg["threads_last_run"] = {"threads": a.threads, "per_job_threads": a.per_job_threads}
    write_json(os.path.join(run_dir, "config.used.json"), cfg)
    write_json(os.path.join(run_dir, "param_table.json"), table)
    rule = {"econ.*": "sim --dump-params 调参区间", "perk.*": "PERK_RANGES（v7 值附近）"}
    if cfg["search_costs"]:
        rule["*.cost"] = "v7 值 ±30% 向内取整，夹到硬边界与 energy.max（消融，超出 P2 键集）"
    else:
        rule["*.cost"] = "冻结在 v7（不搜）"
    write_json(os.path.join(run_dir, "space.json"), {
        "keys": keys, "ranges": {k: list(v) for k, v in ranges.items()}, "rule": rule, "rows": space.describe()})

    ev = Evaluator(seeds, max_ticks, a.threads, a.per_job_threads, cfg["eval_exe"], cfg["patch_version"])
    log = Log(run_dir, keys)
    records = log.records()
    cache = {r["params_key"]: r for r in records if not r.get("error") and r["kind"] in ("cma", "baseline")}
    logged = {(r["gen"], r["idx"]): r["params_key"] for r in records}
    print("数据口径：%s" % DATA_SOURCE)
    print("运行目录 %s；种子 %d..%d（%d 个，公共随机数）；max_ticks %d；格 %s；线程 %d（每进程 %d、并发 %d）" % (
        rel(run_dir), seeds[0], seeds[-1], len(seeds), max_ticks, cell_names(), a.threads, ev.per_job, ev.workers))
    print("搜索键（%d 维）：%s；CMA %s；目标 v%d（硬约束：击倒/局、P(≥124)、顶格中位双侧钉住 v7）" % (
        len(keys), ", ".join(keys), cfg["search"], OBJECTIVE_VERSION))
    if max_ticks < SPEC_SAT_TICKS:
        print("注意：max_ticks %d < %d（10 分钟）：顶格约束与 P(≥124) 都是截断口径，会低估；结论须按 10 分钟复评" % (
            max_ticks, SPEC_SAT_TICKS))

    # v7 基线（同种子、同 max_ticks，缓存）
    base_path = os.path.join(run_dir, "baseline.json")
    if os.path.isfile(base_path):
        baseline = read_json(base_path)
        if baseline["seeds"] != seeds or baseline["max_ticks"] != max_ticks or \
                baseline.get("objective_version") != OBJECTIVE_VERSION:
            raise SystemExit("baseline.json 的种子、max_ticks 或目标版本与本次不同")
    else:
        t0 = time.time()
        bev = ev.evaluate_many([v7_params])[0]
        if bev["error"]:
            raise SystemExit("v7 基线评估失败：" + bev["error"])
        rec = make_record(-1, 0, "baseline", v7_params, space.decode(space.x0()), bev, None, obj_cfg, time.time() - t0)
        baseline = {"data_source": DATA_SOURCE, "params_key": rec["params_key"], "params": v7_params, "seeds": seeds,
                    "max_ticks": max_ticks, "objective_version": OBJECTIVE_VERSION, "cells": bev["cells"],
                    "objective": rec["objective"]}
        write_json(base_path, baseline)
        if (-1, 0) not in logged:
            log.write(rec)
            logged[(-1, 0)] = rec["params_key"]
        print("v7 基线 total=%.4f %s（模拟 %.1fs，墙钟 %.1fs）" % (
            rec["objective"]["total"], {k: round(v, 4) for k, v in rec["objective"]["terms"].items()},
            bev["wall_sec"], time.time() - t0))
    base_cells = baseline["cells"]

    state_path = os.path.join(run_dir, "state.pkl")
    if a.resume and os.path.isfile(state_path):
        with open(state_path, "rb") as f:
            st = pickle.load(f)
        es, gen = st["es"], st["gen"]
        np.random.set_state(st["np_state"])
        print("续跑：已完成 %d 代" % gen)
    else:
        sc = cfg["search"]
        if a.resume and any(g >= 0 for g, _ in logged):
            print("续跑：state.pkl 缺失，按记录的 CMA 设置 %s 从第 0 代重放（已记录的代须与重放逐个一致）" % sc)
        es = cma.CMAEvolutionStrategy(list(space.x0()), float(sc["sigma0"]),
                                      {"bounds": [0.0, 1.0], "popsize": int(sc["popsize"]), "seed": int(sc["seed"]),
                                       "verbose": -9, "maxiter": 10 ** 9})
        gen = 0

    t_start = time.time()
    while gen < gens and not es.stop():
        t_gen = time.time()
        xs = es.ask()
        params_list = [space.full_params(x) for x in xs]
        keys_p = [canonical_params_key(p) for p in params_list]
        for i, k in enumerate(keys_p):
            if (gen, i) in logged and logged[(gen, i)] != k:
                raise SystemExit("续跑重放第 %d 代 #%d 的参数指纹 %s 与日志记录 %s 不一致（CMA 设置或搜索空间变了）；"
                                 "换 --out 重跑" % (gen, i, k, logged[(gen, i)]))
        first = {}
        for i, k in enumerate(keys_p):
            first.setdefault(k, i)
        todo = sorted(i for k, i in first.items() if k not in cache)  # 本代去重、跳过已评估（含续跑缓存）
        evs = dict(zip(todo, ev.evaluate_many([params_list[i] for i in todo])))
        fs, this_gen = [], {}
        for i, x in enumerate(xs):
            if i in evs:
                rec = make_record(gen, i, "cma", params_list[i], space.decode(x), evs[i], base_cells, obj_cfg,
                                  (time.time() - t_gen) / max(1, len(todo)))
                this_gen[keys_p[i]] = rec
                if not rec["error"]:
                    cache[keys_p[i]] = rec
            else:
                src = cache.get(keys_p[i]) or this_gen[keys_p[i]]
                rec = dict(src, gen=gen, idx=i, kind="cma", cached=True, elapsed=0.0, wall_sec=0.0)
            if (gen, i) not in logged:
                log.write(rec)
                logged[(gen, i)] = keys_p[i]
            fs.append(rec["objective"]["total"])
        es.tell(xs, fs)
        gen += 1
        with open(state_path + ".tmp", "wb") as f:
            pickle.dump({"es": es, "gen": gen, "np_state": np.random.get_state()}, f)
        os.replace(state_path + ".tmp", state_path)
        best = min([r["objective"]["total"] for r in cache.values() if r["kind"] == "cma"] + fs)
        n_feas = sum(1 for r in cache.values() if r["kind"] == "cma" and r["objective"].get("feasible"))
        print("第 %d 代：新评估 %d 个，本代最好 %.4f、中位 %.4f；累计最好 %.4f（v7 基线 %.4f）；累计可行 %d；"
              "sigma %.3f；本代 %.0fs" % (gen, len(todo), min(fs), float(np.median(fs)), best,
                                          baseline["objective"]["total"], n_feas, es.sigma, time.time() - t_gen),
              flush=True)
        if a.max_minutes and (time.time() - t_start) / 60.0 >= a.max_minutes:
            print("到达 --max-minutes，停止（可 --resume 续跑）")
            break

    all_records = log.records()
    top = top_records(all_records, a.top)
    cands = []
    for k, r in enumerate(top, 1):
        pf = os.path.join(run_dir, "top-%d.patch.json" % k)
        write_json(pf, patch_doc(r, k, run_dir, seeds, max_ticks))
        cands.append({"rank": k, "params_key": r["params_key"], "gen": r["gen"], "idx": r["idx"],
                      "feasible": bool(r["objective"].get("feasible")),
                      "search_values": r["search_values"], "params": r["params"], "objective": r["objective"],
                      "cells": r["cells"], "patch_file": rel(pf)})
    uniq = {r["params_key"]: r for r in all_records if r["kind"] == "cma" and not r.get("error")}
    n_feas = sum(1 for r in uniq.values() if r["objective"].get("feasible"))
    b_share = baseline["objective"]["terms"]["share"]
    n_better = sum(1 for r in uniq.values() if r["objective"].get("feasible") and r["objective"]["total"] < b_share)
    write_json(os.path.join(run_dir, "top.json"), {
        "data_source": DATA_SOURCE, "seeds": {"first": seeds[0], "count": len(seeds)}, "max_ticks": max_ticks,
        "generations_done": gen, "search_keys": keys, "search_costs": bool(cfg["search_costs"]),
        "baseline_total": baseline["objective"]["total"], "baseline_terms": baseline["objective"]["terms"],
        "objective_config": obj_cfg,
        "unique_candidates": len(uniq), "feasible_candidates": n_feas, "feasible_better_than_v7": n_better,
        "share_floor_note": SHARE_FLOOR_NOTE,
        "note": "搜索期口径（max_ticks %d）；须用 10 分钟（max_ticks 36000）与另一组种子复评："
                "python tools/balance/longrun.py --params <top-k.patch.json> --no-cost-check --proxies casual skilled "
                "--tiers t0 t1 --max-ticks 36000 --first-seed <留出起点>。feasible=false 的候选违反 Boss 强度或顶格约束，"
                "不能作为候选补丁。" % max_ticks,
        "candidates": cands})
    print("唯一候选 %d 个，其中可行 %d 个，可行且优于 v7 基线（total < %.4f）%d 个" % (
        len(uniq), n_feas, b_share, n_better))
    for c in cands:
        print("第 %d 名 total=%.4f %s（第 %d 代 #%d）%s；%s" % (
            c["rank"], c["objective"]["total"], "可行" if c["feasible"] else "不可行", c["gen"], c["idx"],
            {k: round(v, 4) for k, v in c["objective"]["terms"].items()},
            " ".join("%s=%g" % (k.replace("econ.", "").replace(".escalation_permille", ".a"), v)
                     for k, v in c["search_values"].items())))
    print("已写：%s" % ", ".join(rel(os.path.join(run_dir, f)) for f in ("log.csv", "candidates.jsonl", "top.json")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
