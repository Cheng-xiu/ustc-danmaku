"""留出复评汇总（只读）：v7 与 P2 前 3 名候选，同种子 100001..101024，3 代理 × t0..t3 × 36000 tick。

数据：AI 虚拟玩家对局（danmaku_eval），不是真人数据。
输入：tools/balance/runs/econ-p2-holdout/<名>/summary.json 与 raw/<代理>/<档>.json（longrun.py 输出）。
输出：tools/balance/runs/econ-p2-holdout/compare.json；表格打印到 stdout。
用法（工作树根）：D:/ustc-danmaku/.venv/Scripts/python.exe -X utf8 tools/balance/runs/econ-p2-holdout/analyze.py
"""
from __future__ import annotations

import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
sys.path.insert(0, ROOT)
from tools.balance import longrun as lr  # noqa: E402

PATS = ("ring", "course", "mine", "shower")
ZH = ("桃", "课", "金", "淋")
CONFIGS = ["v7", "c1-g26i10", "c2-g26i1", "c3-g24i8"]
PROXIES = ["casual", "skilled", "nn_b1_07630"]
TIERS = ["t0", "t1", "t2", "t3"]
BAND = (0.20, 0.30)


def load(name):
    d = os.path.join(HERE, name)
    s = json.load(open(os.path.join(d, "summary.json"), encoding="utf-8"))
    cells = {}
    for px in PROXIES:
        for t in TIERS:
            cells[(px, t)] = json.load(open(os.path.join(d, "raw", px, t + ".json"), encoding="utf-8"))
    return s, cells


def threshold_u(c0, a, E, r):
    """按 spec §2.2 求最小 u 使 c0+floor(c0*a*u/1000) >= max(c0, E-floor(E*r/1000))；a<=0 返回 None。"""
    if a <= 0:
        return None
    cap = max(c0, E - (E * r) // 1000)
    if c0 >= cap:
        return 0
    need = cap - c0  # floor(c0*a*u/1000) >= need  <=>  c0*a*u >= need*1000
    return -(-need * 1000 // (c0 * a))


def paired(xs, ys):
    d = [y - x for x, y in zip(xs, ys)]
    n = len(d)
    m = sum(d) / n
    sd = math.sqrt(sum((v - m) ** 2 for v in d) / (n - 1)) if n > 1 else 0.0
    se = sd / math.sqrt(n) if n else float("nan")
    return {"mean_diff": m, "ci95": [m - 1.96 * se, m + 1.96 * se], "n": n}


def cell_view(games, max_ticks, params):
    s = lr.summarize(games, max_ticks)
    g37 = s["p_gpa37"]
    use = [s["patterns"][p]["use_share"] for p in PATS]
    ene = [s["patterns"][p]["energy_share"] for p in PATS]
    acc = [s["patterns"][p]["accepted"] for p in PATS]
    en = [s["patterns"][p]["energy_spent"] for p in PATS]
    out = {
        "games": s["games"], "use_share": use, "energy_share": ene, "accepted": acc, "energy": en,
        "avg_paid": [e / a if a else None for e, a in zip(en, acc)],
        "in_band_all4": all(BAND[0] <= u <= BAND[1] for u in use),
        "in_band_count": sum(1 for u in use if BAND[0] <= u <= BAND[1]),
        "p37": {"reached": g37["reached"], "failed": g37["failed"], "undecided": g37["undecided"],
                "lower": g37["bounds"]["lower"], "upper": g37["bounds"]["upper"],
                "envelope": g37["bounds"]["wilson95_envelope"],
                "decided_only": g37["decided_only"]["p"], "decided_only_wilson": g37["decided_only"]["wilson95"],
                "decided_n": g37["decided_only"]["n"]},
        "survival_median_sec": s["survival_sec"]["median"], "survival_median_censored": s["survival_sec"]["median_censored"],
        "survival_mean_sec": s["survival_sec"]["mean"],
        "truncated": s["truncated"], "boss_dead": s["boss_dead"],
        "kills_median": s["kills"]["median"], "kills_per_game": s["kills"]["total"] / s["games"],
        "kpm": s["kills_per_min"],
    }
    # 封顶饱和诊断
    has = all("saturated" in g for g in games)
    out["uses_equal_accepted"] = all(g.get("uses") == g["accepted"] for g in games) if has else None
    if has:
        r = int(params.get("econ.cost_cap_margin_permille", 0))
        sat = {}
        for i, p in enumerate(PATS):
            a = int(params.get("econ.%s.escalation_permille" % p, 0))
            uses = sum(g["uses"][i] for g in games)
            sats = sum(g["saturated"][i] for g in games)
            sg = [g for g in games if g["saturated"][i] > 0]
            # 单调近似的首次封顶出招序号（1 起）：uses - saturated + 1；强化“调课”降基础费可能使其偏离，见说明
            first_idx = [g["uses"][i] - g["saturated"][i] + 1 for g in sg]
            first_t = [g["first_saturated_tick"][i] / 60.0 for g in sg]
            # 按局末基础费与上限的解析门槛序号（第 u*+1 次出招起顶格）
            thr = [threshold_u(g["final_cost_base"][i], a, g["energy_max_end"], r) for g in games]
            thr_ok = [t for t in thr if t is not None]
            sat[p] = {
                "alpha_permille": a, "uses": uses, "saturated": sats,
                "saturated_share": sats / uses if uses else 0.0,
                "games_saturated": len(sg), "games_saturated_share": len(sg) / len(games),
                "first_sat_cast_index_mean": sum(first_idx) / len(first_idx) if first_idx else None,
                "first_sat_sec_mean": sum(first_t) / len(first_t) if first_t else None,
                "analytic_threshold_cast_index_mean": (sum(thr_ok) / len(thr_ok) + 1) if thr_ok else None,
                "analytic_threshold_cast_index_min": (min(thr_ok) + 1) if thr_ok else None,
                "uses_per_game_mean": uses / len(games),
                "uses_per_game_max": max(g["uses"][i] for g in games),
            }
        out["saturation"] = sat
        out["final_cost_mean"] = [sum(g["final_cost_now"][i] for g in games) / len(games) for i in range(4)]
        out["energy_max_end_mean"] = sum(g["energy_max_end"] for g in games) / len(games)
    return out


def fmt_share(v):
    return "/".join("%.1f" % (100 * x) for x in v)


def main():
    data = {}
    for name in CONFIGS:
        if not os.path.isfile(os.path.join(HERE, name, "summary.json")):
            print("缺 %s，跳过" % name)
            continue
        s, cells = load(name)
        params = {k: v for k, v in json.load(open(os.path.join(ROOT, s["params"]["file"]), encoding="utf-8"))["params"]}
        data[name] = {"summary": s, "cells": cells, "params": params}
    if "v7" not in data:
        raise SystemExit("缺 v7 对照")
    out = {"data_source": "AI virtual players (danmaku_eval), not human data",
           "seeds": "100001..101024", "max_ticks": 36000, "configs": {}}
    base = data["v7"]
    for name, D in data.items():
        s = D["summary"]
        cfg = {"params_file": s["params"]["file"], "params_sha256": s["params"]["sha256"],
               "params_key": s["params"]["params_key"], "patch_version_sent": s["patch_version_sent"],
               "eval_exe_sha256": s["eval_exe_sha256"], "command": s["command"],
               "wall_sec": s["throughput"]["wall_sec"],
               "econ": {k: v for k, v in D["params"].items() if k.startswith("econ.") or k.startswith("perk.energy")},
               "cells": {}, "pooled": {}}
        for px in PROXIES:
            for t in TIERS:
                c = D["cells"][(px, t)]
                b = base["cells"][(px, t)]
                assert c["seeds"] == b["seeds"] == list(range(100001, 101025)), (name, px, t)
                assert c["max_ticks"] == 36000
                v = cell_view(c["games"], 36000, D["params"])
                bv = cell_view(b["games"], 36000, base["params"])
                v["config_hash"] = c["config_hash"]
                v["vs_v7"] = {
                    "use_share_pp": [100 * (x - y) for x, y in zip(v["use_share"], bv["use_share"])],
                    "energy_share_pp": [100 * (x - y) for x, y in zip(v["energy_share"], bv["energy_share"])],
                    "kpm_rel": v["kpm"] / bv["kpm"] - 1 if bv["kpm"] else None,
                    "kills_per_game_rel": v["kills_per_game"] / bv["kills_per_game"] - 1,
                    "p37_lower_diff": v["p37"]["lower"] - bv["p37"]["lower"],
                    "p37_upper_diff": v["p37"]["upper"] - bv["p37"]["upper"],
                    "survival_median_diff_sec": v["survival_median_sec"] - bv["survival_median_sec"],
                    "paired_kills": paired([g["kills"] for g in b["games"]], [g["kills"] for g in c["games"]]),
                    "paired_survival_sec": paired([g["ticks"] / 60 for g in b["games"]],
                                                  [g["ticks"] / 60 for g in c["games"]]),
                    "identical_games": sum(1 for x, y in zip(b["games"], c["games"])
                                           if x["kills"] == y["kills"] and x["ticks"] == y["ticks"]
                                           and x["accepted"] == y["accepted"]),
                }
                cfg["cells"]["%s/%s" % (px, t)] = v
        for px in PROXIES:
            games = [g for t in TIERS for g in D["cells"][(px, t)]["games"]]
            cfg["pooled"][px] = cell_view(games, 36000, D["params"])
        # 搜索目标在留出种子上的复算（econ_search.compute_objective，目标 v2 默认配置）
        from tools.balance import econ_search as es
        cm = {"%s/%s" % k: es.cell_metrics(v) for k, v in D["cells"].items()}
        bm = {"%s/%s" % k: es.cell_metrics(v) for k, v in base["cells"].items()}
        s4 = ["casual/t0", "casual/t1", "skilled/t0", "skilled/t1"]
        o4 = es.compute_objective({k: cm[k] for k in s4}, {k: bm[k] for k in s4})
        o12 = es.compute_objective(cm, bm)
        cfg["objective_search4"] = {"total": o4["total"], "feasible": o4["feasible"], "terms": o4["terms"],
                                    "constraints": o4["constraints"],
                                    "by_cell": {k: {kk: o4["by_cell"][k][kk] for kk in ("share", "violation", "viol_kills", "viol_p37", "kills_per_game_delta", "kills_per_game_tol", "p37_delta", "p37_tol")} for k in s4}}
        cfg["objective_all12"] = {"total": o12["total"], "feasible": o12["feasible"], "terms": o12["terms"],
                                  "constraints": o12["constraints"],
                                  "violating_cells": {k: {kk: o12["by_cell"][k][kk] for kk in ("viol_kills", "viol_p37", "kills_per_game_delta", "kills_per_game_tol", "p37_delta", "p37_tol")} for k in o12["by_cell"] if o12["by_cell"][k]["violation"] > 0}}
        out["configs"][name] = cfg
    json.dump(out, open(os.path.join(HERE, "compare.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    # ---- 打印
    for name, cfg in out["configs"].items():
        print("\n## %s  %s  econ=%s  墙钟 %.0fs" % (name, cfg["params_file"], cfg["econ"], cfg["wall_sec"]))
        print("| 格 | 次数占比 %s | 能量占比 | 进带 | 达成/失败/未决 | [下界,上界] | 仅已定 p [W95] (n) | 中位存活 | kpm | Δ次数pp(vs v7) | Δkpm | Δ击倒/局 配对[95%%] |" % "/".join(ZH))
        print("|---|---|---|---|---|---|---|---|---|---|---|---|")
        for key, v in cfg["cells"].items():
            p = v["p37"]
            ms = ("≥%.0f" if v["survival_median_censored"] else "%.0f") % v["survival_median_sec"]
            d = v["vs_v7"]
            print("| %s | %s | %s | %s | %d/%d/%d | [%.3f,%.3f] | %s (%d) | %s | %.2f | %s | %+.1f%% | %+.2f [%+.2f,%+.2f] |" % (
                key, fmt_share(v["use_share"]), fmt_share(v["energy_share"]),
                "全进" if v["in_band_all4"] else "%d/4" % v["in_band_count"],
                p["reached"], p["failed"], p["undecided"], p["lower"], p["upper"],
                ("%.3f [%.3f,%.3f]" % (p["decided_only"], *p["decided_only_wilson"])) if p["decided_n"] else "—",
                p["decided_n"], ms, v["kpm"],
                "/".join("%+.1f" % x for x in d["use_share_pp"]), 100 * d["kpm_rel"],
                d["paired_kills"]["mean_diff"], *d["paired_kills"]["ci95"]))
        o4, o12 = cfg["objective_search4"], cfg["objective_all12"]
        print("\n搜索目标复算（留出种子，目标 v2 默认）：搜索 4 格 total %.4f share %.4f 可行 %s 违约 %.4f 合并击倒Δ %+.4f(容差 %.4f)；"
              "12 格 share %.4f 可行 %s 违约 %.4f 违约格 %s" % (
                  o4["total"], o4["terms"]["share"], o4["feasible"], o4["terms"]["violation"],
                  o4["constraints"]["pooled_kills_delta"], o4["constraints"]["pooled_kills_tol"],
                  o12["terms"]["share"], o12["feasible"], o12["terms"]["violation"],
                  {k: (round(x["kills_per_game_delta"], 4), round(x["kills_per_game_tol"], 4),
                       round(x["p37_delta"], 4), round(x["p37_tol"], 4)) for k, x in o12["violating_cells"].items()}))
        print("平均实付费用 桃/课/金/淋：" + "; ".join(
            "%s %s" % (k, "/".join("%.1f" % x if x else "—" for x in v["avg_paid"])) for k, v in cfg["cells"].items()))
        print("代理合并：" + "; ".join("%s 次数 %s 能量 %s kpm %.2f 击倒/局 %.2f" % (
            px, fmt_share(v["use_share"]), fmt_share(v["energy_share"]), v["kpm"], v["kills_per_game"])
            for px, v in cfg["pooled"].items()))
        if name != "v7":
            print("\n封顶饱和（每格：招 α‰ 顶格出招占比 / 顶格局占比 / 首次顶格序号均值(单调近似) / 解析门槛序号均值 / 首次顶格秒均值 / 每局次数均值,最大）")
            for key, v in cfg["cells"].items():
                parts = []
                for zh, p in zip(ZH, PATS):
                    st = v["saturation"][p]
                    if st["alpha_permille"] <= 0:
                        continue
                    parts.append("%s α%d: %.3f / %.3f / %s / %s / %s / %.1f,%d" % (
                        zh, st["alpha_permille"], st["saturated_share"], st["games_saturated_share"],
                        "%.1f" % st["first_sat_cast_index_mean"] if st["first_sat_cast_index_mean"] else "—",
                        "%.1f" % st["analytic_threshold_cast_index_mean"] if st["analytic_threshold_cast_index_mean"] else "—",
                        "%.0f" % st["first_sat_sec_mean"] if st["first_sat_sec_mean"] else "—",
                        st["uses_per_game_mean"], st["uses_per_game_max"]))
                print("  %s  %s  uses==accepted:%s" % (key, " ; ".join(parts), v["uses_equal_accepted"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
