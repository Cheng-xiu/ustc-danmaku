"""Boss 探索诊断评估（任务 DIAG-EVAL）。数据全部是 AI 虚拟玩家对局，不是真人数据。

只读、不训练。v7 补丁下（补丁参数 + 版本号 7），留出世界种子 2000001–2000064、960x720、强化开、10800 tick 截断。
对象：三个 NN Boss（fresh / explore / b2 的最终模型）与脚本 Boss 预设（novice/casual/skilled/script）。三种口径：
  deploy    部署路径 danmaku_eval（t0 脚本学生 + t2/t4 模型学生，确定性）；
  rand0.25  训练环境路径，参数随机化 0.25（围绕补丁值），学生 argmax（t2/t4；脚本学生装不进 numpy 环境）；
  sample    训练环境路径，学生 softmax 采样（numpy RandomState(--sample-seed)），不随机化参数。
所有口径都带每局数组，供逐种子配对与自助法使用。脚本 Boss 在 rand0.25 / sample 口径下也跑，保证配对同口径。
用法：python tools/train/scripts/eval_boss_diag2.py --out tools/train/runs/boss-v7-diag/eval_diag.json
"""
from __future__ import annotations

import argparse
import functools
import json
import os
import subprocess
import sys
import tempfile
import time

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, ROOT)

from tools.train import danmaku_vec  # noqa: E402
from tools.train.scripts import eval_boss_watch as ew  # noqa: E402
from tools.train.scripts import eval_student as es  # noqa: E402
from tools.train.scripts import eval_tiers as et  # noqa: E402
from tools.train.scripts.eval_boss_final import PATTERNS, summarize  # noqa: E402

TIERS = dict(ew.TIERS)  # t2, t4
PRESETS = ("novice", "casual", "skilled", "script")
NN = [("fresh", "tools/train/runs/boss-v7-fresh/models/boss_01145.udnn"),
      ("explore", "tools/train/runs/boss-v7-explore/models/boss_01145.udnn"),
      ("b2", "tools/train/runs/boss-b2/models/boss_02289.udnn")]


def pack(s, g, kills, ticks):
    s["per_game_kills"] = [int(k) for k in kills]
    s["per_game_ticks"] = [int(t) for t in ticks]
    s["per_game_kpm"] = [k / t * 3600.0 for k, t in zip(kills, ticks)]
    return s


def deploy(boss, params, seeds, a):
    """boss: ('script', 预设) 或 ('model', 路径)。返回 {t0,t2,t4: 汇总}。"""
    b = {"kind": "script", "preset": boss[1]} if boss[0] == "script" else {"kind": "model", "model": os.path.abspath(boss[1])}
    inp = {"boss": b, "seeds": seeds, "max_ticks": a.max_ticks, "perks": True, "field": [960, 720], "params": params,
           "patch_version": 7, "threads": a.threads,
           "student_tiers": [{"name": "t0", "model": None}] + [
               {"name": n, "model": os.path.join(ew.TIER_DIR, f), "mix": 1000} for n, f in ew.TIERS]}
    with tempfile.TemporaryDirectory() as td:
        ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f)
        r = subprocess.run([os.path.abspath(a.eval_exe), ip, "-o", op], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit("danmaku_eval 失败：%s" % r.stderr)
        with open(op, "r", encoding="utf-8") as f:
            res = json.load(f)
    out = {}
    for t in res["tiers"]:
        g, pt = t["games"], t["metrics"]["patterns"]
        att = sum(pt[p]["attempts"] for p in PATTERNS)
        rej = sum(sum(pt[p]["rejected"].values()) for p in PATTERNS)
        s = summarize([x["kills"] for x in g], [x["ticks"] for x in g], [int(bool(x["boss_dead"])) for x in g],
                      [x["boss_hits_taken"] for x in g], [pt[p]["accepted"] for p in PATTERNS],
                      [pt[p]["energy_spent"] for p in PATTERNS], rej / att if att else 0.0,
                      et.distinct_games(g, ("ticks", "kills", "boss_hits_taken", "boss_dead", "perk_picks", "deployed")))
        out[t["name"]] = pack(s, g, [x["kills"] for x in g], [x["ticks"] for x in g])
    return out


def env_cell(boss, tier, rnd, sample_seed, seeds, a):
    policy = et.make_policy(os.path.join(ew.TIER_DIR, TIERS[tier]), sample_seed)
    kw = {"boss_preset": boss[1]} if boss[0] == "script" else {"opponent": os.path.abspath(boss[1])}
    orig = es.DanmakuVecEnv
    es.DanmakuVecEnv = functools.partial(danmaku_vec.DanmakuVecEnv, patch=a.patch, **kw)
    try:
        res, g = es.eval_env_path(policy, seeds, rnd, a.max_ticks, True, a.threads)
    finally:
        es.DanmakuVecEnv = orig
    use = [sum(x["use_" + p] for x in g) for p in PATTERNS]
    en = [float(np.mean([x["energy_" + p] for x in g])) for p in PATTERNS]
    s = summarize([x["kills"] for x in g], [x["ticks"] for x in g], [int(x["boss_dead"]) for x in g],
                  [x["boss_hits"] for x in g], use, en, np.mean([x["reject_rate"] for x in g]), et.distinct_games(g))
    s["student_survival_s_mean"] = res["student_survival_s_mean_all"]
    return pack(s, g, [x["kills"] for x in g], [x["ticks"] for x in g])


def line(tag, s):
    print("%-30s kpm %6.2f 死 %5.3f 接受 %s 能量 %s 不同局 %d" % (
        tag, s["kills_per_min"], s["boss_dead_frac"], "/".join("%.1f" % s["accepted"][p] for p in PATTERNS),
        "/".join("%.2f" % s["energy_share"][p] for p in PATTERNS), s["distinct_games"]), flush=True)


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--patch", default="tools/train/runs/boss-b2/patch_v7.json")
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--max-ticks", type=int, default=10800)
    ap.add_argument("--sample-seed", type=int, default=20261209)
    ap.add_argument("--eval-exe", default=os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe"))
    a = ap.parse_args()
    seeds = list(range(2000001, 2000065))
    params = [[k, v] for k, v in danmaku_vec.load_patch_pairs(a.patch)]
    bosses = [(l, ("model", p)) for l, p in NN] + [(p, ("script", p)) for p in PRESETS]
    out = {"data_source": "AI virtual players, not human data", "seeds": [seeds[0], seeds[-1]], "field": [960, 720],
           "patch": a.patch, "patch_version": 7, "max_ticks": a.max_ticks, "sample_seed": a.sample_seed,
           "bosses": {l: b[1] for l, b in bosses}, "cells": {}}
    for lab, b in bosses:
        t0 = time.time()
        c = out["cells"].setdefault(lab, {})
        for t, s in deploy(b, params, seeds, a).items():
            c.setdefault("deploy", {})[t] = s
            line("[deploy %s %s]" % (lab, t), s)
        for vn, rnd, ss in (("rand0.25", 0.25, None), ("sample", 0.0, a.sample_seed)):
            for t in TIERS:
                s = env_cell(b, t, rnd, ss, seeds, a)
                c.setdefault(vn, {})[t] = s
                line("[%s %s %s]" % (vn, lab, t), s)
        print("-- %s %.0fs" % (lab, time.time() - t0), flush=True)
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write("\n")


if __name__ == "__main__":
    main()
