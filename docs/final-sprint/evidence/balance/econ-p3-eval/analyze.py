"""P3 三臂 NN Boss 留出复评汇总（只读）。

数据：AI 虚拟玩家对局（danmaku_eval，与网页同一 C 核心），不是真人数据。
输入：tools/balance/runs/econ-p3-eval/{a0,a40,a80}/summary.json 与 raw/<代理>/<档>.json（longrun.py 输出，run_all.sh 产生）。
      a0 = v7 原补丁（α=0）；a40 = patch_a40r150.json；a80 = patch_a80r150.json（make_patches.py 生成）。
模型代理名：nn_b1_07630（现网 b1，内置）、e40（econ40 最终=最佳，同一文件）、e80f/e80b（econ80 最终/最佳 u01160）、
          ctrlf/ctrlb（ctrl 最终/最佳 u01520）。
输出：compare.json；表格打印到 stdout（重定向为 analyze.out.txt）。
用法（工作树根）：D:/ustc-danmaku/.venv/Scripts/python.exe -X utf8 tools/balance/runs/econ-p3-eval/analyze.py > tools/balance/runs/econ-p3-eval/analyze.out.txt

配对：所有格子共用种子 200001..201024；同档同种子配对。
- 击倒/局、存活秒：逐种子差的均值，95% 区间 = 均值 ± 1.96·sd/√n。
- 次数/能量占比（比值的和）：按种子做配对自助法（两边用同一组重抽种子），B=2000，rng 种子 20261211，取 2.5%/97.5% 分位。
不同经济下“同一出招次数”的代价不同，跨经济的占比差只是现象描述；P(≥124) 删失口径同 longrun.gpa37_outcomes。
"""
from __future__ import annotations

import json
import math
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
sys.path.insert(0, ROOT)
from tools.balance import longrun as lr  # noqa: E402

PATS = ("ring", "course", "mine", "shower")
ZH = ("桃", "课", "金", "淋")
TIERS = ["t0", "t1", "t2", "t3"]
BAND = (0.20, 0.30)
SEEDS = list(range(200001, 201025))
MAX_TICKS = 36000
B = 2000
RNG_SEED = 20261211

ECON = {  # 运行目录 → (标签, α‰, r‰)
    "a0": ("α=0", 0, 0),
    "a40": ("α=40/r=150", 40, 150),
    "a80": ("α=80/r=150", 80, 150),
}
MODELS = {  # 代理名 → (说明, 训练经济)
    "e40": ("econ40 最终=最佳 u1526", "a40"),
    "e80f": ("econ80 最终 u1526", "a80"),
    "e80b": ("econ80 最佳 u1160", "a80"),
    "ctrlf": ("ctrl 最终 u1526", "a0"),
    "ctrlb": ("ctrl 最佳 u1520", "a0"),
    "nn_b1_07630": ("现网 b1_07630（参照）", "a0"),
}
RUN_MODELS = {
    "a0": ["nn_b1_07630", "e40", "e80f", "e80b", "ctrlf", "ctrlb"],
    "a40": ["nn_b1_07630", "e40", "ctrlf", "ctrlb"],
    "a80": ["e80f", "e80b"],
}


def load_all():
    data, meta = {}, {}
    for run, models in RUN_MODELS.items():
        d = os.path.join(HERE, run)
        s = json.load(open(os.path.join(d, "summary.json"), encoding="utf-8"))
        params = dict(json.load(open(os.path.join(ROOT, s["params"]["file"]), encoding="utf-8"))["params"])
        meta[run] = {"params_file": s["params"]["file"], "params_sha256": s["params"]["sha256"],
                     "params_key": s["params"]["params_key"], "patch_version_sent": s["patch_version_sent"],
                     "eval_exe": s["eval_exe"], "eval_exe_sha256": s["eval_exe_sha256"],
                     "command": s.get("command"), "wall_sec": s["throughput"]["wall_sec"],
                     "proxies": s["proxies"],
                     "econ": {k: v for k, v in params.items() if k.startswith("econ.")}}
        _, a, r = ECON[run]
        for p in PATS:
            assert int(params.get("econ.%s.escalation_permille" % p, 0)) == a, (run, p)
        assert int(params.get("econ.cost_cap_margin_permille", 0)) == r, run
        for px in models:
            for t in TIERS:
                c = json.load(open(os.path.join(d, "raw", px, t + ".json"), encoding="utf-8"))
                assert c["seeds"] == SEEDS, (run, px, t)
                assert c["max_ticks"] == MAX_TICKS
                assert [g["seed"] for g in c["games"]] == SEEDS, (run, px, t)
                data[(px, run, t)] = c
    return data, meta


def cell_view(games):
    s = lr.summarize(games, MAX_TICKS)
    g37 = s["p_gpa37"]
    use = [s["patterns"][p]["use_share"] for p in PATS]
    ene = [s["patterns"][p]["energy_share"] for p in PATS]
    acc = [s["patterns"][p]["accepted"] for p in PATS]
    en = [s["patterns"][p]["energy_spent"] for p in PATS]
    n = s["games"]
    out = {
        "games": n, "use_share": use, "energy_share": ene, "accepted": acc, "energy": en,
        "accepted_per_game": [a / n for a in acc],
        "avg_paid": [e / a if a else None for e, a in zip(en, acc)],
        "in_band_use_count": sum(1 for u in use if BAND[0] <= u <= BAND[1]),
        "in_band_use_all4": all(BAND[0] <= u <= BAND[1] for u in use),
        "in_band_energy_count": sum(1 for u in ene if BAND[0] <= u <= BAND[1]),
        "p37": {"reached": g37["reached"], "failed": g37["failed"], "undecided": g37["undecided"],
                "lower": g37["bounds"]["lower"], "upper": g37["bounds"]["upper"],
                "envelope": g37["bounds"]["wilson95_envelope"],
                "decided_only": g37["decided_only"]["p"], "decided_only_wilson": g37["decided_only"]["wilson95"],
                "decided_n": g37["decided_only"]["n"]},
        "survival_median_sec": s["survival_sec"]["median"], "survival_median_censored": s["survival_sec"]["median_censored"],
        "boss_dead": s["boss_dead"], "truncated": s["truncated"],
        "kills_per_game": s["kills"]["total"] / n, "kills_median": s["kills"]["median"],
        "kpm": s["kills_per_min"],
        "rejected": {p: s["patterns"][p]["rejected"] for p in PATS},
    }
    has = all("uses" in g for g in games)
    out["uses_equal_accepted"] = all(g["uses"] == g["accepted"] for g in games) if has else None
    if all("saturated" in g for g in games):
        out["saturated_share"] = [sum(g["saturated"][i] for g in games) / max(1, sum(g["uses"][i] for g in games))
                                  for i in range(4)]
    return out


def arrays(games):
    acc = np.array([g["accepted"] for g in games], dtype=np.float64)
    en = np.array([g["energy"] for g in games], dtype=np.float64)
    kills = np.array([g["kills"] for g in games], dtype=np.float64)
    surv = np.array([g["ticks"] / 60.0 for g in games], dtype=np.float64)
    return acc, en, kills, surv


def normal_paired(x, y):
    d = y - x
    n = len(d)
    m = float(d.mean())
    se = float(d.std(ddof=1) / math.sqrt(n)) if n > 1 else float("nan")
    return {"mean_diff": m, "ci95": [m - 1.96 * se, m + 1.96 * se], "n": n}


def share_boot(accx, accy, rng_idx):
    """配对自助：rng_idx 形状 (B, n)。返回 (点估计差 4, 下 4, 上 4)。"""
    def sh(a):
        return a / a.sum(axis=-1, keepdims=True)
    px = sh(accx.sum(0))
    py = sh(accy.sum(0))
    bx = accx[rng_idx].sum(1)  # (B,4)
    by = accy[rng_idx].sum(1)
    db = sh(by) - sh(bx)
    lo, hi = np.percentile(db, [2.5, 97.5], axis=0)
    return (py - px).tolist(), lo.tolist(), hi.tolist()


def paired_compare(cx, cy, rng_idx):
    ax, ex, kx, sx = arrays(cx["games"])
    ay, ey, ky, sy = arrays(cy["games"])
    u, ul, uh = share_boot(ax, ay, rng_idx)
    e, el, eh = share_boot(ex, ey, rng_idx)
    return {
        "use_share_diff": u, "use_share_ci95": [ul, uh],
        "energy_share_diff": e, "energy_share_ci95": [el, eh],
        "accepted_per_game_diff": [normal_paired(ax[:, i], ay[:, i]) for i in range(4)],
        "kills": normal_paired(kx, ky),
        "kills_rel": float(ky.mean() / kx.mean() - 1) if kx.mean() else None,
        "survival_sec": normal_paired(sx, sy),
        "p37_lower_diff": float((ky >= 124).mean() - (kx >= 124).mean()),
    }


# 关键对比：(组, 标签, X=(模型, 经济), Y=(模型, 经济))，报告 Y − X
COMPARISONS = [
    ("A 换招：econ 臂（自身训练经济）− ctrl 臂（α=0）", [
        ("e40@α40 − ctrlf@α0（最终 vs 最终）", ("ctrlf", "a0"), ("e40", "a40")),
        ("e40@α40 − ctrlb@α0（最佳 vs 最佳）", ("ctrlb", "a0"), ("e40", "a40")),
        ("e80f@α80 − ctrlf@α0（最终 vs 最终）", ("ctrlf", "a0"), ("e80f", "a80")),
        ("e80b@α80 − ctrlb@α0（最佳 vs 最佳）", ("ctrlb", "a0"), ("e80b", "a80")),
    ]),
    ("A' 同规则下的策略差：econ 臂模型 − ctrl 臂模型（同一经济）", [
        ("e40 − ctrlf @α40", ("ctrlf", "a40"), ("e40", "a40")),
        ("e40 − ctrlb @α40", ("ctrlb", "a40"), ("e40", "a40")),
        ("e40 − ctrlf @α0", ("ctrlf", "a0"), ("e40", "a0")),
        ("e80f − ctrlf @α0", ("ctrlf", "a0"), ("e80f", "a0")),
        ("e80b − ctrlb @α0", ("ctrlb", "a0"), ("e80b", "a0")),
    ]),
    ("B 机制本身：同一模型 α>0 − α=0", [
        ("e40：α40 − α0", ("e40", "a0"), ("e40", "a40")),
        ("e80f：α80 − α0", ("e80f", "a0"), ("e80f", "a80")),
        ("e80b：α80 − α0", ("e80b", "a0"), ("e80b", "a80")),
        ("ctrlf：α40 − α0", ("ctrlf", "a0"), ("ctrlf", "a40")),
        ("ctrlb：α40 − α0", ("ctrlb", "a0"), ("ctrlb", "a40")),
        ("b1：α40 − α0", ("nn_b1_07630", "a0"), ("nn_b1_07630", "a40")),
    ]),
    ("C 冷启动重训本身：ctrl − b1（α=0）", [
        ("ctrlf − b1 @α0", ("nn_b1_07630", "a0"), ("ctrlf", "a0")),
        ("ctrlb − b1 @α0", ("nn_b1_07630", "a0"), ("ctrlb", "a0")),
    ]),
]


def pct4(v):
    return "/".join("%.1f" % (100 * x) for x in v)


def pp_ci(d, lo, hi):
    return " ".join("%+.1f[%+.1f,%+.1f]" % (100 * a, 100 * b, 100 * c) for a, b, c in zip(d, lo, hi))


def own_or_cross(px, run):
    return "训练" if MODELS[px][1] == run else "交叉"


def main():
    data, meta = load_all()
    rng = np.random.default_rng(RNG_SEED)
    rng_idx = rng.integers(0, len(SEEDS), size=(B, len(SEEDS)))
    out = {"data_source": "AI virtual players (danmaku_eval), not human data",
           "seeds": "200001..201024", "max_ticks": MAX_TICKS, "band": BAND,
           "bootstrap": {"B": B, "rng_seed": RNG_SEED, "unit": "seed, paired (same resampled seeds on both sides)"},
           "runs": meta, "models": {k: {"label": v[0], "train_econ": v[1]} for k, v in MODELS.items()},
           "cells": {}, "pooled": {}, "comparisons": {}}

    # 一致性：同一经济下各模型的 config_hash 相同（只取决于参数与档位学生模型）
    for run, models in RUN_MODELS.items():
        for t in TIERS:
            hs = {data[(px, run, t)]["config_hash"] for px in models}
            assert len(hs) == 1, (run, t, hs)

    for run, models in RUN_MODELS.items():
        for px in models:
            for t in TIERS:
                c = data[(px, run, t)]
                v = cell_view(c["games"])
                v["config_hash"] = c["config_hash"]
                v["boss"] = c["boss"]
                out["cells"]["%s|%s|%s" % (px, run, t)] = v
            pooled = [g for t in TIERS for g in data[(px, run, t)]["games"]]
            out["pooled"]["%s|%s" % (px, run)] = cell_view(pooled)

    for group, items in COMPARISONS:
        out["comparisons"][group] = {}
        for label, (mx, rx), (my, ry) in items:
            row = {"x": [mx, rx], "y": [my, ry], "tiers": {}}
            for t in TIERS:
                row["tiers"][t] = paired_compare(data[(mx, rx, t)], data[(my, ry, t)], rng_idx)
            # 四档合并（每档 1024 局等权；自助法在档内按种子同步重抽）
            gx = {"games": [g for t in TIERS for g in data[(mx, rx, t)]["games"]]}
            gy = {"games": [g for t in TIERS for g in data[(my, ry, t)]["games"]]}
            idx4 = np.concatenate([rng_idx + k * len(SEEDS) for k in range(4)], axis=1)
            row["pooled"] = paired_compare(gx, gy, idx4)
            out["comparisons"][group][label] = row

    json.dump(out, open(os.path.join(HERE, "compare.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    # ---------------- 打印
    print("# P3 三臂 NN Boss 留出复评（AI 虚拟玩家对局，不是真人数据）")
    print("种子 200001..201024（每格 1024 局），max_ticks 36000（10 分钟），学生 t0..t3，perks 开，960x720；"
          "次数占比顺序 桃/课/金/淋（%%）。自助 B=%d，rng %d。" % (B, RNG_SEED))
    for run, m in meta.items():
        print("- %s（%s）：%s sha256 %s… 指纹 %s，patch_version_sent %s，exe sha256 %s…，墙钟 %.0f s，econ=%s" % (
            run, ECON[run][0], m["params_file"], m["params_sha256"][:16], m["params_key"], m["patch_version_sent"],
            m["eval_exe_sha256"][:16], m["wall_sec"], m["econ"]))
    print("- 模型：")
    for px, (lab, tr) in MODELS.items():
        pr = meta["a0"]["proxies"].get(px) or meta["a40"]["proxies"].get(px) or meta["a80"]["proxies"].get(px)
        print("  - %s = %s，训练经济 %s：%s sha256 %s" % (px, lab, ECON[tr][0], pr["model"], pr["model_sha256"]))

    print("\n## 1. 逐格表（模型 × 经济 × 档位）")
    print("进带 = 次数占比落在 [20%,30%] 的招数；★ = 四招全部进带。P 列为 P(死亡前累计击倒≥124)：达成/失败/未决 [下界,上界]。")
    print("| 模型 | 经济 | 训练/交叉 | 档 | 次数占比 | 能量占比 | 进带(次数/能量) | 每局出招 桃/课/金/淋 | 均价 桃/课/金/淋 | 达成/失败/未决 | [下界,上界] | 仅已定 p [W95] (n) | 击倒/局 | 中位存活 s | kpm |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    star_cells = []
    for px in MODELS:
        for run in ("a0", "a40", "a80"):
            if px not in RUN_MODELS[run]:
                continue
            for t in TIERS + ["合并"]:
                v = out["cells"]["%s|%s|%s" % (px, run, t)] if t != "合并" else out["pooled"]["%s|%s" % (px, run)]
                p = v["p37"]
                ms = ("≥%.0f" if v["survival_median_censored"] else "%.0f") % v["survival_median_sec"]
                band = ("★" if v["in_band_use_all4"] else "") + "%d/%d" % (v["in_band_use_count"], v["in_band_energy_count"])
                if v["in_band_use_all4"]:
                    star_cells.append((px, run, t))
                print("| %s | %s | %s | %s | %s | %s | %s | %s | %s | %d/%d/%d | [%.3f,%.3f] | %s (%d) | %.1f | %s | %.2f |" % (
                    px, ECON[run][0], own_or_cross(px, run), t, pct4(v["use_share"]), pct4(v["energy_share"]), band,
                    "/".join("%.1f" % a for a in v["accepted_per_game"]),
                    "/".join("—" if a is None else "%.1f" % a for a in v["avg_paid"]),
                    p["reached"], p["failed"], p["undecided"], p["lower"], p["upper"],
                    ("%.3f [%.3f,%.3f]" % (p["decided_only"], *p["decided_only_wilson"])) if p["decided_n"] else "—",
                    p["decided_n"], v["kills_per_game"], ms, v["kpm"]))
    print("\n（“合并”行 = 四档各 1024 局直接相加，仅作描述；不同档位不合并下结论。）")
    n_cells = sum(len(m) * 4 for m in RUN_MODELS.values())
    star_tier = [c for c in star_cells if c[2] != "合并"]
    print("\n四招次数占比全部进带的格：%d / %d 个（逐档）；%s" % (
        len(star_tier), n_cells, ", ".join("%s@%s/%s" % c for c in star_cells) or "无"))
    hist = {}
    for k, v in out["cells"].items():
        hist[v["in_band_use_count"]] = hist.get(v["in_band_use_count"], 0) + 1
    print("逐档格子按“次数占比进带招数”分布：%s" % ", ".join("%d 招 %d 格" % (k, hist[k]) for k in sorted(hist)))
    # 哪些招进带
    which = {z: 0 for z in ZH}
    for v in out["cells"].values():
        for z, u in zip(ZH, v["use_share"]):
            if BAND[0] <= u <= BAND[1]:
                which[z] += 1
    print("各招进带格数：%s" % ", ".join("%s %d" % kv for kv in which.items()))

    print("\n## 2. 配对对比（Y − X，同档同种子配对；占比差单位 pp，[95% 自助区间]；击倒/局为配对均值差 [95%]）")
    for group, rows in out["comparisons"].items():
        print("\n### %s" % group)
        print("| 对比 | 档 | Δ次数占比 桃 / 课 / 金 / 淋 | Δ能量占比 桃 / 课 / 金 / 淋 | Δ击倒/局 [95%] (相对) | Δ存活 s [95%] | ΔP下界 |")
        print("|---|---|---|---|---|---|---|")
        for label, row in rows.items():
            for t in TIERS + ["合并"]:
                c = row["tiers"][t] if t != "合并" else row["pooled"]
                k = c["kills"]
                s = c["survival_sec"]
                print("| %s | %s | %s | %s | %+.1f [%+.1f,%+.1f] (%+.1f%%) | %+.0f [%+.0f,%+.0f] | %+.3f |" % (
                    label, t, pp_ci(c["use_share_diff"], *c["use_share_ci95"]),
                    pp_ci(c["energy_share_diff"], *c["energy_share_ci95"]),
                    k["mean_diff"], k["ci95"][0], k["ci95"][1], 100 * (c["kills_rel"] or 0),
                    s["mean_diff"], s["ci95"][0], s["ci95"][1], c["p37_lower_diff"]))
    print("\n## 3. 校验")
    print("- 所有格种子恰为 200001..201024，逐局 seed 顺序一致：通过（assert）。")
    print("- 同一经济、同一档位下各模型 config_hash 相同：通过（assert）。")
    uea = [v["uses_equal_accepted"] for v in out["cells"].values()]
    print("- 逐局 uses == accepted：%s（None 表示该 exe 未输出 uses 字段）" % (
        "全部 True" if all(x is True for x in uea) else str(sorted(set(map(str, uea))))))
    print("- longrun.py 自带检查：逐局求和 = danmaku_eval 档位合计（运行期 SystemExit 检查，日志无报错即通过）。")
    print("数据：AI 虚拟玩家对局，不是真人数据。")


if __name__ == "__main__":
    main()
