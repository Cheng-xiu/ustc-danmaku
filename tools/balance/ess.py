"""有效不同局数（effective sample size）统计：在留出种子上逐 Boss×档位统计“不同局”数。

口径：一局的指纹 = (ticks, kills, boss_dead, boss_hits_taken, accepted 向量)；同一 Boss×档位内，
指纹互不相同的局数即“有效不同局数”。NN 对 NN 在 danmaku_eval 里 Boss 为 argmax、学生按 mix 抽签，
分散来自世界种子、强化抽签与学生抽签；评估器没有“参数随机化”开关，所以以此如实统计。
全部为 AI 虚拟玩家对局。
"""
from __future__ import annotations

import argparse
import os
import sys

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance.common import read_json, resolve, utf8_stdout, write_json  # noqa: E402
from tools.balance.evaluate import EvalSettings, run_units, seed_list  # noqa: E402


def fingerprints(units) -> dict:
    out: dict = {}
    for u in units:
        for tn, t in u["tiers"].items():
            key = (u["boss"], tn)
            for g in t["games"]:
                out.setdefault(key, []).append((g["ticks"], g["kills"], g["boss_dead"], g["boss_hits_taken"], tuple(g["accepted"])))
    return out


def ess_table(params: dict, seeds, settings: EvalSettings, workers: int = 6) -> dict:
    units = run_units(params, seeds, settings, group_size=1, workers=workers)
    res = {}
    for (b, t), fps in sorted(fingerprints(units).items()):
        res["%s/%s" % (b, t)] = {"games": len(fps), "distinct": len(set(fps))}
    return res


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--run", required=True)
    ap.add_argument("--patch", help="补丁 JSON；不给 = 基线（默认配置）")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    utf8_stdout()
    run = resolve(a.run)
    cfg = read_json(os.path.join(run, "config.used.json"))
    st = EvalSettings.from_dict(cfg["eval"])
    params = {}
    if a.patch:
        pj = read_json(resolve(a.patch))
        params = {k: v for k, v in pj["params"]}
    tab = ess_table(params, seed_list(cfg["seeds"]["holdout"]), st, a.workers)
    for k, v in tab.items():
        print("%-14s 局=%d 不同局=%d" % (k, v["games"], v["distinct"]))
    if a.out:
        write_json(a.out, {"data_source": "AI virtual players, not human data", "ess": tab})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
