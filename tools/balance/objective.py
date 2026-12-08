"""目标函数（越小越好），每项单独输出便于画图与审查。

total = w_share × 占比惩罚 + w_cv × 效率离散度 + w_diff × 难度偏差 + w_reg × L1 正则 + w_human × 人类项

1. 占比惩罚 share：各档位里四招“能量占比”（默认；可改 use_share 次数占比，或写成列表 ["energy_share","use_share"]
   取两者惩罚的平均）偏离 [15%, 40%] 的距离之和，按档位 weight 加权平均。注意：能量占比会被费用机械地改变
   （把过热招式降价也能把它的能量占比压进区间，演练中出现过），所以正式运行建议同时看次数占比。例：占比 (0.94, 0.04, 0.01, 0) → 0.54 + 0.11 + 0.14 + 0.15 = 0.94。
2. 效率离散度 efficiency_cv：各档位四招“每百能量击倒”的变异系数（总体标准差/均值），加权平均。
   从未使用的招效率记 0（占比项也会罚它）；四招全为 0 时记 1。
3. 难度偏差 difficulty：每个档位的 target（可配）里每个指标落在 [lo, hi] 外的距离 ÷ (hi − lo)，求和后按档位加权平均。
   支持 survival_median_sec（Boss 中位存活秒，截断局按截断计）、kills_3min_median、kills_per_min、boss_dead_rate、
   reject_rate。
4. L1 正则 reg_l1：搜索键离散后的归一化值与基线之差的绝对值的平均（让补丁小而可读）。
5. 人类项 human（真人数据，第三环）：读人类选招能量占比 JSON（服务器 /api/insight 的 patternShare.skills 或 tools/insight 产出），
   样本量 n 的权重 min(1, n/n_full)（默认 n_full = 200）。模型：人类在候选配置下的占比 ≈ AI 占比(候选) + [人类占比 − AI 占比](基线)，
   对它施加与 1 相同的区间惩罚。无文件、n = 0 或没有基线 AI 占比时该项为 0。只读真人字段，绝不读 bots 段；
   来源无法确认是真人（或声明为机器人/AI）的文件直接报错，不会被当成人类数据（见 load_human）。
"""
from __future__ import annotations

import math
import os
from typing import Sequence

import numpy as np

from tools.balance.common import PATTERNS, read_json, rel, resolve

DEFAULT_OBJECTIVE = {
    "share_metric": "energy_share",
    "share_band": [0.15, 0.40],
    "weights": {"share": 1.0, "efficiency_cv": 0.5, "difficulty": 1.0, "reg_l1": 0.5, "human": 1.0},
    "human_n_full": 200,
}
TERMS = ("share", "efficiency_cv", "difficulty", "reg_l1", "human")
TARGET_GETTERS = {
    "survival_median_sec": lambda m: m["survival_sec"]["median"],
    "kills_3min_median": lambda m: m["kills_3min"]["median"] if "kills_3min" in m else float("nan"),
    "kills_per_min": lambda m: m["kills_per_min"],
    "boss_dead_rate": lambda m: m["boss_dead_rate"],
    "reject_rate": lambda m: m["reject_rate"],
}


def merged_objective_config(cfg: dict | None) -> dict:
    out = {k: (dict(v) if isinstance(v, dict) else v) for k, v in DEFAULT_OBJECTIVE.items()}
    if cfg:
        for k, v in cfg.items():
            if k == "weights":
                out["weights"].update(v)
            else:
                out[k] = v
    return out


def band_penalty(shares: Sequence[float], band: Sequence[float]) -> float:
    lo, hi = float(band[0]), float(band[1])
    return float(sum(max(0.0, lo - s) + max(0.0, s - hi) for s in shares))


def coef_variation(values: Sequence[float]) -> float:
    v = np.asarray(values, dtype=float)
    mu = v.mean()
    if mu <= 0:
        return 1.0
    return float(v.std() / mu)


def interval_penalty(value: float, lo: float, hi: float) -> float:
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return 1.0  # 指标不可得（例如 max_ticks 不是 3 分钟时的 kills_3min）按 1 计，避免悄悄忽略目标
    width = max(float(hi) - float(lo), 1e-9)
    if value < lo:
        return (lo - value) / width
    if value > hi:
        return (value - hi) / width
    return 0.0


def tier_shares(tm: dict, metric: str) -> list[float]:
    return [float(tm["patterns"][p][metric]) for p in PATTERNS]


_NON_HUMAN_MARKERS = ("bot", "virtual", "ai ", "ai-", "ai_", "script", "model", "danmaku_eval", "虚拟", "机器人")


def _declares_non_human(d: dict) -> bool:
    if d.get("isBot") is True:
        return True
    if _declares_human(d):  # 例如 "human players (isBot=false)"：以 human 开头的声明不按子串误判
        return False
    ds = d.get("data_source")
    if isinstance(ds, str):
        low = ds.strip().lower() + " "
        return low.startswith("ai") or any(m in low for m in _NON_HUMAN_MARKERS)
    return False


def _declares_human(d: dict) -> bool:
    if d.get("isBot") is False:
        return True
    ds = d.get("data_source")
    return isinstance(ds, str) and (ds.strip().lower().startswith("human") or ds.strip().startswith("真人"))


def load_human(path: str | None) -> dict | None:
    """读人类（真人）选招占比。人类项只能用真人数据，所以来源必须可确认：
    - 服务器 /api/insight 完整响应：顶层有 humanRuns 与 patternShare（顶层 patternShare 是真人汇总，bots 段一律不读）；
    - 其他文件（如 tools/insight 产出 {n 或 runs, shares 或 skills 或 patternShare:{skills}}）必须显式声明真人来源：
      `"isBot": false` 或 `"data_source": "human…"`。
    不给路径或文件不存在 → None（人类项为 0）；真人样本为空（占比为 null）→ None；
    文件存在但声明为机器人/AI 数据，或无法确认是真人数据（例如单独存下的 /api/insight bots 段）→ ValueError，
    避免虚拟玩家数据悄悄进入人类项。返回 {n, shares:[4], source}。"""
    if not path:
        return None
    p = resolve(path)
    if not os.path.isfile(p):
        return None
    d = read_json(p)
    if not isinstance(d, dict):
        raise ValueError("人类数据文件格式不对（应为 JSON 对象）：%s" % path)
    if _declares_non_human(d):
        raise ValueError("人类数据文件声明为机器人/AI 数据，不能进入人类项：%s" % path)
    is_server = "humanRuns" in d and isinstance(d.get("patternShare"), dict)
    if not is_server and not _declares_human(d):
        raise ValueError("无法确认 %s 是真人数据：需要服务器 /api/insight 完整响应（含 humanRuns），"
                         "或显式声明 \"isBot\": false / \"data_source\": \"human…\"" % path)
    ps = d.get("patternShare") if isinstance(d.get("patternShare"), dict) else {}
    skills = ps.get("skills") if is_server else (ps.get("skills") or d.get("skills") or d.get("shares"))
    if not isinstance(skills, dict) or any(skills.get(k) is None for k in PATTERNS):
        return None
    if is_server:
        n = ps.get("runsUsed", 0)
    else:
        n = ps.get("runsUsed", d.get("n", d.get("runs", 0)))
    n = int(n or 0)
    shares = [float(skills[k]) for k in PATTERNS]
    s = sum(shares)
    if s > 0:
        shares = [x / s for x in shares]
    return {"n": n, "shares": shares, "source": rel(p)}


def human_weight(n: int, n_full: float) -> float:
    return float(min(1.0, max(0, n) / float(n_full))) if n_full > 0 else 0.0


def compute(metrics: dict, x_dec: np.ndarray, x0: np.ndarray, settings, cfg: dict | None = None,
            human: dict | None = None, baseline_overall_shares: Sequence[float] | None = None) -> dict:
    """返回 {total, terms:{…}, weighted:{…}, details:{…}}。settings 是 EvalSettings（取档位 weight 与 target）。"""
    c = merged_objective_config(cfg)
    band, w = c["share_band"], c["weights"]
    metrics_list = c["share_metric"] if isinstance(c["share_metric"], (list, tuple)) else [c["share_metric"]]
    for mm in metrics_list:
        if mm not in ("energy_share", "use_share"):
            raise KeyError("share_metric 只能是 energy_share / use_share（或两者的列表）：%r" % mm)
    metric = "energy_share"  # 人类占比（服务器 features.mjs）是能量占比，人类项固定按能量占比比较
    tw = np.array([t.weight for t in settings.tiers], dtype=float)
    tw = tw / tw.sum()
    share_t, cv_t, diff_t, diff_detail = {}, {}, {}, {}
    for t in settings.tiers:
        tm = metrics["tiers"][t.name]
        share_t[t.name] = float(np.mean([band_penalty(tier_shares(tm, mm), band) for mm in metrics_list]))
        cv_t[t.name] = coef_variation([tm["patterns"][p]["kills_per_100_energy"] for p in PATTERNS])
        dsum, dd = 0.0, {}
        for key, rng in (t.target or {}).items():
            if key not in TARGET_GETTERS:
                raise KeyError("未知难度目标 %s（可用：%s）" % (key, ", ".join(TARGET_GETTERS)))
            val = TARGET_GETTERS[key](tm)
            pen = interval_penalty(val, rng[0], rng[1])
            dd[key] = {"value": val, "target": list(rng), "penalty": pen}
            dsum += pen
        diff_t[t.name] = dsum
        diff_detail[t.name] = dd
    names = [t.name for t in settings.tiers]
    terms = {
        "share": float(sum(a * share_t[n] for a, n in zip(tw, names))),
        "efficiency_cv": float(sum(a * cv_t[n] for a, n in zip(tw, names))),
        "difficulty": float(sum(a * diff_t[n] for a, n in zip(tw, names))),
        "reg_l1": float(np.mean(np.abs(np.asarray(x_dec) - np.asarray(x0)))) if len(x0) else 0.0,
        "human": 0.0,
    }
    ai_overall = [metrics["overall"]["patterns"][p][metric] for p in PATTERNS]
    human_detail = None
    if human and baseline_overall_shares is not None and human.get("n", 0) > 0:
        hw = human_weight(human["n"], c["human_n_full"])
        delta = [h - b for h, b in zip(human["shares"], baseline_overall_shares)]
        pred = [min(1.0, max(0.0, a + d)) for a, d in zip(ai_overall, delta)]
        terms["human"] = hw * band_penalty(pred, band)
        human_detail = {"n": human["n"], "weight_n": hw, "human_shares_baseline": human["shares"],
                        "ai_shares_baseline": list(baseline_overall_shares), "predicted_human_shares": pred,
                        "data_source": "human players (server replay-verified, isBot=false)"}
    weighted = {k: float(w.get(k, 0.0)) * terms[k] for k in TERMS}
    return {
        "total": float(sum(weighted.values())),
        "terms": terms,
        "weighted": weighted,
        "details": {"share_by_tier": share_t, "efficiency_cv_by_tier": cv_t, "difficulty_by_tier": diff_detail,
                    "ai_overall_shares": ai_overall, "share_metric": metrics_list, "share_band": list(band),
                    "human": human_detail},
    }
