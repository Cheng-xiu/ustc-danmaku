"""留出复评：基线 + 搜索前 N 名在没见过的留出种子上复评，按种子做成对自助法 95% 区间，选定最终候选。

用法：
    .venv/Scripts/python.exe -m tools.balance.holdout --run tools/balance/runs/dryrun [--workers 4] [--bootstrap 1000]

- 留出种子取配置 seeds.holdout（与搜索种子、训练留出种子 2000001–2000064 都不重叠）。
- 每个种子一个评估单元（并行 workers 个 danmaku_eval 进程、每个 threads/workers 线程），所以自助法按种子重抽样即可精确重算全部指标；
  所有候选共用同一组重抽样下标（成对），差值区间直接反映“同一批对局里候选比基线好多少”。
- 选定规则：在点估计优于基线的候选中，优先选“与基线差值的 95% 区间上界 < 0”（显著更好）者里点估计最小的；
  都不显著时选点估计最小者并标注 significant=false；没有任何候选优于基线时 final 为 null（不建议出补丁）。
- 多重比较：本脚本给出的区间都是未校正的 95% 区间。从 N 个候选里挑点估计最优者（赢家）时，赢家的未校正区间对其真实
  改进有乐观偏差（赢家诅咒）。本脚本不做校正，也不改选择逻辑；输出里的 n_candidates（非基线候选数）与
  multiple_comparison_corrected=false 如实标注，校正由调用方负责（iterate.accept_decision 按 n_candidates 做 Bonferroni）。
- “策略微调后复评”（HANDOFF §8）需要 NN Boss 在新配置下微调，本工具不做；用脚本 Boss 时不需要。
数据口径：AI 虚拟玩家对局，不是真人数据。
"""
from __future__ import annotations

import argparse
import os
import sys
import time
from typing import Sequence

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance.common import PATTERNS, read_json, resolve, utf8_stdout, write_json  # noqa: E402
from tools.balance.evaluate import aggregate, run_units, seed_list  # noqa: E402
from tools.balance.search import load_context  # noqa: E402
from tools.balance import objective as obj  # noqa: E402


def key_metrics(metrics: dict, res: dict, settings) -> dict:
    """自助法要给区间的标量指标（扁平化）。"""
    out = {"objective.total": res["total"]}
    for k, v in res["terms"].items():
        out["objective." + k] = v
    for p in PATTERNS:
        out["overall.%s.energy_share" % p] = metrics["overall"]["patterns"][p]["energy_share"]
        out["overall.%s.kills_per_100_energy" % p] = metrics["overall"]["patterns"][p]["kills_per_100_energy"]
    out["overall.reject_rate"] = metrics["overall"]["reject_rate"]
    for t in settings.tiers:
        tm = metrics["tiers"][t.name]
        pre = "tier.%s." % t.name
        for p in PATTERNS:
            out[pre + p + ".energy_share"] = tm["patterns"][p]["energy_share"]
            out[pre + p + ".use_share"] = tm["patterns"][p]["use_share"]
            out[pre + p + ".kills_per_100_energy"] = tm["patterns"][p]["kills_per_100_energy"]
            out[pre + p + ".reject_rate"] = tm["patterns"][p]["reject_rate"]
        out[pre + "survival_median_sec"] = tm["survival_sec"]["median"]
        out[pre + "survival_mean_sec"] = tm["survival_sec"]["mean"]
        if "kills_3min" in tm:
            out[pre + "kills_3min_median"] = tm["kills_3min"]["median"]
            out[pre + "kills_3min_mean"] = tm["kills_3min"]["mean"]
        out[pre + "kills_per_min"] = tm["kills_per_min"]
        out[pre + "boss_dead_rate"] = tm["boss_dead_rate"]
        out[pre + "reject_rate"] = tm["reject_rate"]
        out[pre + "share_penalty"] = res["details"]["share_by_tier"][t.name]
        out[pre + "efficiency_cv"] = res["details"]["efficiency_cv_by_tier"][t.name]
    return out


def ci(samples: np.ndarray, alpha: float = 0.05) -> list[float]:
    s = samples[np.isfinite(samples)]
    if s.size == 0:
        return [float("nan"), float("nan")]
    return [float(np.quantile(s, alpha / 2)), float(np.quantile(s, 1 - alpha / 2))]


def bootstrap(cands: list[dict], ctx, B: int, rng_seed: int, baseline_shares) -> None:
    """就地给每个候选加 ci 与 delta_vs_baseline。cands[0] 是基线。"""
    n_seeds = len(cands[0]["seed_index"])
    rng = np.random.RandomState(rng_seed)
    draws = [np.bincount(rng.randint(0, n_seeds, n_seeds), minlength=n_seeds) for _ in range(B)]
    samples = []
    for c in cands:
        rows = []
        for cnt in draws:
            mult = [float(cnt[i]) for i in c["seed_index"]]
            m = aggregate(c["units"], ctx.settings, mult)
            r = ctx.objective(m, np.asarray(c["x"]), baseline_shares)
            rows.append(key_metrics(m, r, ctx.settings))
        samples.append(rows)
    names = list(samples[0][0].keys())
    for c, rows in zip(cands, samples):
        c["ci95"] = {n: ci(np.array([r.get(n, np.nan) for r in rows], dtype=float)) for n in names}
    base_rows = samples[0]
    for c, rows in zip(cands, samples):
        d = {}
        for n in names:
            diff = np.array([r.get(n, np.nan) - b.get(n, np.nan) for r, b in zip(rows, base_rows)], dtype=float)
            d[n] = {"point": c["point"].get(n, np.nan) - cands[0]["point"].get(n, np.nan), "ci95": ci(diff)}
        c["delta_vs_baseline"] = d


def choose_final(cands: list[dict]) -> dict:
    base = cands[0]["point"]["objective.total"]
    better = [c for c in cands[1:] if c["point"]["objective.total"] < base]
    if not better:
        return {"label": None, "significant": False,
                "reason": "没有候选在留出种子上的目标值优于基线（%.4f），不建议出补丁" % base}
    sig = [c for c in better if c["delta_vs_baseline"]["objective.total"]["ci95"][1] < 0]
    pool = sig or better
    best = min(pool, key=lambda c: c["point"]["objective.total"])
    d = best["delta_vs_baseline"]["objective.total"]
    return {"label": best["label"], "significant": bool(sig),
            "reason": "留出目标值 %.4f（基线 %.4f，差值 %.4f，95%% 区间 [%.4f, %.4f]）%s" % (
                best["point"]["objective.total"], base, d["point"], d["ci95"][0], d["ci95"][1],
                "，区间不含 0" if sig else "，区间含 0：改进不显著")}


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="前 N 名候选的留出复评与自助法区间")
    ap.add_argument("--run", required=True, help="search 的运行目录")
    ap.add_argument("--top", type=int)
    ap.add_argument("--workers", type=int)
    ap.add_argument("--threads", type=int, help="总线程（默认配置值，后台训练时不超过 4）")
    ap.add_argument("--bootstrap", type=int)
    ap.add_argument("--count", type=int, help="覆盖留出种子个数")
    ap.add_argument("--out", help="默认 <run>/holdout.json")
    a = ap.parse_args(argv)
    utf8_stdout()
    run_dir = resolve(a.run)
    ctx = load_context(run_dir)
    hc = dict(ctx.cfg.get("holdout") or {})
    top_n = a.top or int(hc.get("top", 3))
    B = a.bootstrap or int(hc.get("bootstrap", 1000))
    if a.threads:
        ctx.settings.threads = a.threads
    workers = a.workers or int(hc.get("workers", ctx.settings.threads))
    seed_spec = dict(ctx.cfg["seeds"]["holdout"]) if isinstance(ctx.cfg["seeds"]["holdout"], dict) else ctx.cfg["seeds"]["holdout"]
    if a.count and isinstance(seed_spec, dict):
        seed_spec["count"] = a.count
    seeds = seed_list(seed_spec)
    search_seeds = set(ctx.seeds("search"))
    if search_seeds & set(seeds):
        raise SystemExit("留出种子与搜索种子重叠，拒绝复评")
    baseline = read_json(os.path.join(run_dir, "baseline.json"))
    top = read_json(os.path.join(run_dir, "top.json"))["candidates"][:top_n]
    baseline_shares = baseline["baseline_shares"]

    cands = [{"label": "baseline", "params_key": baseline["params_key"], "params": baseline["params"], "x": baseline["x"]}]
    for c in top:
        cands.append({"label": "rank%d" % c["rank"], "params_key": c["params_key"], "params": c["params"], "x": c["x"],
                      "search_total": c["objective"]["total"]})
    t0 = time.time()
    seed_pos = {s: i for i, s in enumerate(seeds)}
    for c in cands:
        units = run_units(c["params"], seeds, ctx.settings, group_size=1, workers=workers, workdir=os.path.join(run_dir, "tmp"))
        c["units"] = units
        c["seed_index"] = [seed_pos[u["seeds"][0]] for u in units]
        m = aggregate(units, ctx.settings)
        r = ctx.objective(m, np.asarray(c["x"]), baseline_shares)
        c["metrics"], c["objective"] = m, r
        c["point"] = key_metrics(m, r, ctx.settings)
        print("%-9s 留出 total=%.4f terms=%s（%.0fs）" % (c["label"], r["total"],
              {k: round(v, 4) for k, v in r["terms"].items()}, time.time() - t0))
    bootstrap(cands, ctx, B, int(hc.get("bootstrap_seed", 7)), baseline_shares)
    final = choose_final(cands)
    print("选定：%s —— %s" % (final["label"], final["reason"]))
    out = {
        "data_source": "AI virtual players (danmaku_eval), not human data",
        "holdout_seeds": {"first": seeds[0], "count": len(seeds)} if seeds == list(range(seeds[0], seeds[0] + len(seeds))) else seeds,
        "search_seeds": sorted(search_seeds), "bootstrap": {"B": B, "unit": "seed (paired across candidates)",
                                                            "seed": int(hc.get("bootstrap_seed", 7))},
        "eval": ctx.settings.describe(), "objective_config": ctx.obj_cfg,
        "human": ctx.human, "base_patch": ctx.base_patch,
        "candidates": [{k: v for k, v in c.items() if k not in ("units", "seed_index")} for c in cands],
        "n_candidates": len(cands) - 1, "multiple_comparison_corrected": False,
        "ci_note": "区间为未校正 95%；赢家（点估计最优者）的区间对真实改进有乐观偏差，n_candidates 个候选需调用方做多重比较校正",
        "final": final, "elapsed_s": round(time.time() - t0, 1),
    }
    write_json(resolve(a.out) if a.out else os.path.join(run_dir, "holdout.json"), out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
