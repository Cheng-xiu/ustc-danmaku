"""Boss 阶段一终评（任务 BFE）。数据全部是 AI 虚拟玩家对局，不是真人数据。

复用 eval_tiers.py 的训练环境路径（env_eval）与 danmaku_eval 部署路径。统一口径：留出世界种子
2000001–2000064、960×720、强化开、10800 tick（3 分钟）截断。Boss 候选 = 脚本预设 + NN 检查点；
学生 = t1–t4（apps/web/src/content/tiers.json 的模型，mix 1000）。

* 部署路径（danmaku_eval，与网页同一核心挂接点，t0 脚本学生 + t1–t4）：确定性，只靠强化抽签分散；
* 训练环境路径（numpy 前向）：NN Boss 另跑 rand0.25（参数随机化 0.25，学生 argmax）与 sample（学生 softmax
  采样）两种分散口径；脚本 Boss 只跑 argmax 默认配置。每格报告有效不同局数。

输出每格：Boss 每分钟击倒（总击倒/总时长）、3 分钟击倒数中位、Boss 死亡率、Boss 受击、
四招各自接受次数与能量占比、拒绝率。
用法（仓库根目录）：
    .venv/Scripts/python.exe tools/train/scripts/eval_boss_final.py --out tools/train/runs/boss-final/eval_boss_final.json
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, ROOT)

from tools.train.scripts import eval_tiers as et  # noqa: E402

PATTERNS = ("ring", "course", "mine", "shower")  # 桃李苑 / 选课系统 / 一教金矿 / 期末总评
TICKS_PER_MIN = 3600.0
TIER_DIR = os.path.join(ROOT, "apps", "web", "src", "content", "models")
TIERS = [("t1", "t1-s1_00080.udnn"), ("t2", "t2-s1_00960.udnn"), ("t3", "t3-s2_00400.udnn"),
         ("t4", "t4-s2_02289.udnn")]


def summarize(kills, ticks, boss_dead, hits, acc, energy, rej_rate, distinct):
    """kills/ticks/boss_dead/hits：每局数组；acc/energy：4 项总量；rej_rate：每局拒绝率均值。"""
    kills, ticks = np.asarray(kills, float), np.asarray(ticks, float)
    acc_all, en_all = sum(acc), sum(energy)
    n = len(kills)
    return {
        "games": n, "distinct_games": distinct,
        "kills_per_min": float(kills.sum() / (ticks.sum() / TICKS_PER_MIN)),
        "kills_median": float(np.median(kills)), "kills_mean": float(kills.mean()),
        "boss_dead": int(sum(boss_dead)), "boss_dead_frac": float(sum(boss_dead)) / n,
        "boss_hits_mean": float(np.mean(hits)),
        "ticks_mean": float(ticks.mean()),
        "accepted": {p: float(a) / n for p, a in zip(PATTERNS, acc)},  # 每局平均接受次数
        "use_share": {p: (a / acc_all if acc_all else 0.0) for p, a in zip(PATTERNS, acc)},
        "energy_share": {p: (e / en_all if en_all else 0.0) for p, e in zip(PATTERNS, energy)},
        "reject_rate": float(rej_rate),
    }


def env_cell(student_path, opp, rnd, sseed, a, seeds):
    res, games = et.env_eval(student_path, opp, seeds, a.max_ticks, rnd, a.threads, True, sseed)
    g = games
    use = [sum(x["use_" + p] for x in g) for p in PATTERNS]
    # 训练环境的 energy_<p> 是每局能量占比；按每局总接受次数加权近似总量占比不准，直接取各局占比的均值
    en = [float(np.mean([x["energy_" + p] for x in g])) for p in PATTERNS]
    out = summarize([x["kills"] for x in g], [x["ticks"] for x in g], [int(x["boss_dead"]) for x in g],
                    [x["boss_hits"] for x in g], use, en, np.mean([x["reject_rate"] for x in g]), res["distinct_games"])
    out["student_survival_s_mean"] = res["student_survival_s_mean_all"]
    out["energy_share_note"] = "各局能量占比的均值"
    return out


def deploy_cell(opp, seeds, a, student_models):
    """danmaku_eval：t0 脚本学生 + t1–t4。返回 {档位: 汇总}。"""
    label, preset, bp = et.parse_opponent(opp)
    boss = {"kind": "script", "preset": preset} if preset else {"kind": "model", "model": os.path.abspath(bp)}
    inp = {"boss": boss, "seeds": seeds, "max_ticks": a.max_ticks, "perks": True, "field": [960, 720],
           "student_tiers": [{"name": "t0", "model": None}] + [
               {"name": n, "model": os.path.abspath(p), "mix": 1000} for n, p in student_models]}
    with tempfile.TemporaryDirectory() as td:
        ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f)
        r = subprocess.run([os.path.abspath(a.eval_exe), ip, "-o", op], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit("danmaku_eval 失败（%d）：%s" % (r.returncode, r.stderr))
        with open(op, "r", encoding="utf-8") as f:
            res = json.load(f)
    out = {}
    for t in res["tiers"]:
        m, g = t["metrics"], t["games"]
        pt = m["patterns"]
        attempts = sum(pt[p]["attempts"] for p in PATTERNS)
        rej = sum(sum(pt[p]["rejected"].values()) for p in PATTERNS)
        s = summarize([x["kills"] for x in g], [x["ticks"] for x in g], [int(bool(x["boss_dead"])) for x in g],
                      [x["boss_hits_taken"] for x in g], [pt[p]["accepted"] for p in PATTERNS],
                      [pt[p]["energy_spent"] for p in PATTERNS], rej / attempts if attempts else 0.0,
                      et.distinct_games(g, ("ticks", "kills", "boss_hits_taken", "boss_dead", "perk_picks", "deployed")))
        s["energy_share_note"] = "总能量花费占比"
        s["student_model_hash"] = t.get("student_model_hash")
        out[t["name"]] = s
    return out, res["setup"].get("boss_model_hash")


def line(tag, s):
    print("%-34s kpm %6.2f 中位 %5.1f 死 %2d/%d 受击 %5.2f 桃/课/金/淋 能量 %s 拒 %.3f 不同局 %d" % (
        tag, s["kills_per_min"], s["kills_median"], s["boss_dead"], s["games"], s["boss_hits_mean"],
        "/".join("%.2f" % s["energy_share"][p] for p in PATTERNS), s["reject_rate"], s["distinct_games"]), flush=True)


def main() -> int:
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", default=os.path.join(ROOT, "tools", "train", "runs", "boss-b1", "models"))
    ap.add_argument("--checkpoints", nargs="*", default=["00640", "01280", "02560", "03840", "05120", "06400", "07630"])
    ap.add_argument("--presets", nargs="*", default=["script", "skilled", "casual"])
    ap.add_argument("--first-seed", type=int, default=2000001)
    ap.add_argument("--count", type=int, default=64)
    ap.add_argument("--max-ticks", type=int, default=10800)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--sample-seed", type=int, default=20261209)
    ap.add_argument("--eval-exe", default=os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe"))
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    seeds = list(range(a.first_seed, a.first_seed + a.count))
    students = [(n, os.path.join(TIER_DIR, f)) for n, f in TIERS]
    opps = [(p, p) for p in a.presets] + [("b1_" + c, os.path.join(a.run, "boss_%s.udnn" % c)) for c in a.checkpoints]
    out = {"data_source": "AI virtual players, not human data", "seeds": [seeds[0], seeds[-1]], "field": [960, 720],
           "perks": True, "max_ticks": a.max_ticks, "sample_seed": a.sample_seed,
           "students": {n: os.path.relpath(p, ROOT).replace("\\", "/") for n, p in students},
           "bosses": {}, "deploy": {}, "env": {}}
    for lab, spec in opps:
        is_nn = spec.endswith(".udnn")
        out["bosses"][lab] = os.path.relpath(spec, ROOT).replace("\\", "/") if is_nn else spec
        opp = (lab, None, spec) if is_nn else (lab, spec, None)
        t0 = time.time()
        d, bh = deploy_cell(opp[0:1][0] + "=" + spec if is_nn else spec, seeds, a, students)
        out["deploy"][lab] = {"boss_model_hash": bh, "tiers": d}
        for t, s in d.items():
            line("[deploy %s vs %s]" % (lab, t), s)
        variants = [("argmax", 0.0, None)] + ([("rand0.25", 0.25, None), ("sample", 0.0, a.sample_seed)] if is_nn else [])
        for vname, rnd, ss in variants:
            for t, p in students:
                s = env_cell(p, opp, rnd, ss, a, seeds)
                out["env"].setdefault(lab, {}).setdefault(vname, {})[t] = s
                line("[env %s/%s vs %s]" % (lab, vname, t), s)
        print("-- %s 完成 %.0fs" % (lab, time.time() - t0), flush=True)
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
