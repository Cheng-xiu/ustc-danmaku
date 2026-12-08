"""学生模型对不同脚本 Boss 强度预设的留出评估（任务 E2）。数据全部是 AI 虚拟玩家对局，不是真人数据。

复用 tools/train/scripts/eval_student.py 的两条评估路径，只是把 Boss 换成指定的强度预设：
1. 训练环境路径（danmaku_vec，auto_reset 关，boss_preset 固定）：学生每局命中 Boss 次数、Boss 每分钟击倒、
   学生平均存活（秒，截断时仍活着的按截断计入）等；
2. 部署路径（--c-eval）：danmaku_eval 的 boss.preset（C 侧 ai_model_load 加载同一 UDNN1，
   student.nn_mix_permille = 1000），另含核心脚本学生档作对照。

用法：
    .venv/Scripts/python.exe tools/train/env/eval_presets.py --model M.udnn --presets novice script \\
        --first-seed 2000001 --count 64 --c-eval --out result.json
--model 也可写 still / random（同 eval_student.py）。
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
from tools.train.scripts import eval_student as es  # noqa: E402

TICKS_PER_SEC = 60.0


def env_path(policy_spec, preset, seeds, a):
    policy, info = es.make_policy(policy_spec, np.random.RandomState(12345))
    orig = es.DanmakuVecEnv
    es.DanmakuVecEnv = functools.partial(danmaku_vec.DanmakuVecEnv, boss_preset=preset)
    try:
        res, games = es.eval_env_path(policy, seeds, a.randomize, a.max_ticks, not a.no_perks, a.threads)
    finally:
        es.DanmakuVecEnv = orig
    assert all(int(g["boss_preset"]) == danmaku_vec.preset_index(preset) for g in games)
    return res, info


def c_path(model, preset, seeds, a):
    inp = {"boss": {"kind": "script", "preset": preset}, "seeds": [int(s) for s in seeds],
           "max_ticks": a.max_ticks, "perks": not a.no_perks, "student_tiers": [{"name": "script", "model": None}]}
    if model not in ("still", "random"):
        inp["student_tiers"].append({"name": "model", "model": os.path.abspath(model), "mix": 1000})
    with tempfile.TemporaryDirectory() as td:
        ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f)
        r = subprocess.run([a.eval_exe, ip, "-o", op], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit("danmaku_eval 失败（%d）：%s" % (r.returncode, r.stderr))
        with open(op, "r", encoding="utf-8") as f:
            res = json.load(f)
    out = {"boss_preset": res["setup"].get("boss_preset"), "boss_tuning": res["setup"].get("boss_tuning"), "tiers": []}
    for t in res["tiers"]:
        m = t["metrics"]
        ticks = sum(g["ticks"] for g in t["games"])
        out["tiers"].append({
            "name": t["name"], "student_policy": t["student_policy"], "games": m["games"],
            "boss_dead": m["boss_dead"], "kills_per_min": m["kills_total"] / (ticks / TICKS_PER_SEC / 60.0),
            "boss_hits_taken_mean": m["boss_hits_taken_mean"], "gpa_mean": m["gpa_mean"],
            "ticks_mean": ticks / max(len(t["games"]), 1)})
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--presets", nargs="+", default=["novice", "script"])
    ap.add_argument("--first-seed", type=int, default=2000001)
    ap.add_argument("--count", type=int, default=64)
    ap.add_argument("--randomize", type=float, default=0.0)
    ap.add_argument("--max-ticks", type=int, default=7200)
    ap.add_argument("--no-perks", action="store_true")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--c-eval", action="store_true")
    ap.add_argument("--eval-exe", default=os.path.join(ROOT, "build", "train-env",
                                                        "danmaku_eval.exe" if os.name == "nt" else "danmaku_eval"))
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    seeds = list(range(a.first_seed, a.first_seed + a.count))
    out = {"data_source": "AI virtual players (student policy vs script Boss presets), not human data",
           "model": a.model, "seeds": [seeds[0], seeds[-1]], "randomize": a.randomize, "max_ticks": a.max_ticks,
           "perks": not a.no_perks, "presets": {}}
    for p in a.presets:
        t0 = time.time()
        res, info = env_path(a.model, p, seeds, a)
        entry = {"env_path": res, "wall_s": round(time.time() - t0, 2)}
        out["policy"] = info
        if a.c_eval:
            entry["c_eval"] = c_path(a.model, p, seeds, a)
        out["presets"][p] = entry
        e = res
        print("[%s] 学生每局命中 Boss %.3f | Boss 每分钟击倒 %.2f | 学生平均存活 %.1f s | Boss 死亡 %d/%d" % (
            p, e["boss_hits_mean"], e["kills_per_min"], e["student_survival_s_mean_all"], e["boss_dead"],
            e["games"]), flush=True)
        if a.c_eval:
            for t in entry["c_eval"]["tiers"]:
                print("    部署路径 %-6s 每局命中 %.3f | 每分钟击倒 %.2f | Boss 死亡 %d/%d" % (
                    t["name"], t["boss_hits_taken_mean"], t["kills_per_min"], t["boss_dead"], t["games"]),
                    flush=True)
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=1)
            f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
