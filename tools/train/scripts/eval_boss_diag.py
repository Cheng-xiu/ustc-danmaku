"""Boss 探索诊断评估（任务 DIAG）。数据全部是 AI 虚拟玩家对局，不是真人数据。

只读：对若干 Boss 模型在 v7 补丁下评估。口径：留出世界种子 2000001–2000064、960x720、强化开、10800 tick 截断。
* 部署路径（danmaku_eval，t0 脚本学生 + t2/t4 模型学生，补丁参数 + 版本号 7）：确定性，报告有效不同局数；
* 训练环境路径（numpy 前向，t2/t4 学生，参数随机化 0.25 围绕补丁值）：学生 argmax；另一种为学生 softmax 采样。
  t0 为脚本学生，训练环境路径装不了，所以 t0 只有部署路径。
并对每个 Boss 相对基准（第一个）做逐种子配对比较（每局每分钟击倒的差，自助法 95% 置信区间）。
用法：python tools/train/scripts/eval_boss_diag.py --out X.json b2=路径 A=路径 B=路径
"""
from __future__ import annotations

import argparse
import functools
import json
import os
import sys

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, ROOT)

from tools.train import danmaku_vec  # noqa: E402
from tools.train.scripts import eval_boss_watch as ew  # noqa: E402
from tools.train.scripts import eval_student as es  # noqa: E402
from tools.train.scripts import eval_tiers as et  # noqa: E402
from tools.train.scripts.eval_boss_final import PATTERNS, summarize  # noqa: E402

TIERS = dict(ew.TIERS)


def env_cell(boss_path, tier, rnd, sample_seed, seeds, patch, max_ticks, threads):
    policy = et.make_policy(os.path.join(ew.TIER_DIR, TIERS[tier]), sample_seed)
    orig = es.DanmakuVecEnv
    es.DanmakuVecEnv = functools.partial(danmaku_vec.DanmakuVecEnv, opponent=os.path.abspath(boss_path), patch=patch)
    try:
        res, g = es.eval_env_path(policy, seeds, rnd, max_ticks, True, threads)
    finally:
        es.DanmakuVecEnv = orig
    use = [sum(x["use_" + p] for x in g) for p in PATTERNS]
    en = [float(np.mean([x["energy_" + p] for x in g])) for p in PATTERNS]
    s = summarize([x["kills"] for x in g], [x["ticks"] for x in g], [int(x["boss_dead"]) for x in g],
                  [x["boss_hits"] for x in g], use, en, np.mean([x["reject_rate"] for x in g]),
                  et.distinct_games(g))
    s["per_game_kpm"] = [x["kills"] / x["ticks"] * 3600.0 for x in g]
    return s


def paired(a, b, rng):
    d = np.asarray(a) - np.asarray(b)
    boots = [rng.choice(d, len(d)).mean() for _ in range(4000)]
    return {"mean_diff": float(d.mean()), "ci95": [float(np.percentile(boots, 2.5)), float(np.percentile(boots, 97.5))]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("models", nargs="+", help="标签=路径.udnn，第一个为基准")
    ap.add_argument("--patch", default="tools/train/runs/boss-b2/patch_v7.json")
    ap.add_argument("--out", required=True)
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--max-ticks", type=int, default=10800)
    a = ap.parse_args()
    seeds = list(range(2000001, 2000065))
    params = [[k, v] for k, v in danmaku_vec.load_patch_pairs(a.patch)]
    exe = os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe")
    out = {"data_source": "AI virtual players, not human data", "seeds": [2000001, 2000064], "deploy": {}, "env": {}}
    for item in a.models:
        lab, path = item.split("=", 1)
        d = ew.evaluate(path, params, seeds, a.max_ticks, exe, a.threads)
        out["deploy"][lab] = d
        for t, s in d.items():
            print("[deploy %s %s] kpm %.2f 死 %.3f 接受 %s 能量 %s 不同局 %d" % (
                lab, t, s["kills_per_min"], s["boss_dead_frac"], "/".join("%.1f" % s["accepted"][p] for p in PATTERNS),
                "/".join("%.2f" % s["energy_share"][p] for p in PATTERNS), s["distinct_games"]), flush=True)
        for t in ("t2", "t4"):
            for vn, rnd, ss in (("rand0.25", 0.25, None), ("sample", 0.0, 20261209)):
                s = env_cell(path, t, rnd, ss, seeds, a.patch, a.max_ticks, a.threads)
                out["env"].setdefault(lab, {}).setdefault(vn, {})[t] = s
                print("[env %s/%s %s] kpm %.2f 死 %.3f 接受 %s 能量 %s 不同局 %d" % (
                    lab, vn, t, s["kills_per_min"], s["boss_dead_frac"], "/".join("%.1f" % s["accepted"][p] for p in PATTERNS),
                    "/".join("%.2f" % s["energy_share"][p] for p in PATTERNS), s["distinct_games"]), flush=True)
    base = a.models[0].split("=")[0]
    rng = np.random.RandomState(7)
    out["paired_vs_" + base] = {}
    for lab in out["env"]:
        if lab == base:
            continue
        for vn in ("rand0.25", "sample"):
            for t in ("t2", "t4"):
                out["paired_vs_" + base]["%s/%s/%s" % (lab, vn, t)] = paired(
                    out["env"][lab][vn][t]["per_game_kpm"], out["env"][base][vn][t]["per_game_kpm"], rng)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    for k, v in out["paired_vs_" + base].items():
        print("paired", k, v)


if __name__ == "__main__":
    main()
