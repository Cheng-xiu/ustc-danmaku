"""学生模型留出种子评估（任务 TR1）。数据全部是 AI 虚拟玩家对局，不是真人数据。

两条路径：
1. 训练环境路径（danmaku_vec，auto_reset 关）：每个环境用 dmk_reset_one 指定一个留出世界种子，学生全部由
   UDNN1 模型（numpy 参考前向 udnn.forward + argmax，与部署推理一致）控制，Boss 为脚本 kind 0。统计：
   每名学生的存活时间（同一智能体槽一条命）、每分钟击倒、Boss 受击、学生受击等。
   --model 也可写 still（全部站住）或 random（均匀随机）作对照。
2. 部署路径（--c-eval）：调用 build/train-env/danmaku_eval（C 侧 ai_model_load 加载同一 UDNN1 到全局学生槽，
   student.nn_mix_permille=1000），与脚本学生档位在同一批种子上对比。danmaku_eval 不给存活时间，只给击倒、Boss 受击等。

用法：
    .venv/Scripts/python.exe tools/train/scripts/eval_student.py --model tools/train/runs/student-s1/models/student_last.udnn \
        --first-seed 2000001 --count 64 --c-eval --out result.json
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

from tools.train import udnn  # noqa: E402
from tools.train.danmaku_vec import DanmakuVecEnv  # noqa: E402

TICKS_PER_SEC = 60.0


def make_policy(spec: str, rng: np.random.RandomState):
    if spec == "still":
        return (lambda obs: np.full(obs.shape[:2], 8, np.int32)), {"policy": "still"}
    if spec == "random":
        return (lambda obs: rng.randint(0, 9, size=obs.shape[:2]).astype(np.int32)), {"policy": "random"}
    with open(spec, "rb") as f:
        data = f.read()
    m = udnn.read_udnn(data)
    if m.role != udnn.ROLE_STUDENT:
        raise SystemExit("模型角色不是学生：%d" % m.role)

    def act(obs):
        n, a, d = obs.shape
        logits = udnn.forward(m, obs.reshape(n * a, d))[0]
        return udnn.argmax_first(logits).reshape(n, a).astype(np.int32)

    return act, {"policy": "udnn", "model": spec, "bytes": len(data), "obs_dim": m.obs_dim, "hidden": m.hidden,
                 "heads": m.heads, "feature_version": m.feature_version}


def eval_env_path(policy, seeds, randomize, max_ticks, perks, threads):
    n = len(seeds)
    env = DanmakuVecEnv("student", n, seed=0, threads=threads, max_ticks=max_ticks, perks=perks,
                        randomize=randomize, auto_reset=False)
    lib = env._lib
    for i, s in enumerate(seeds):
        if not lib.dmk_reset_one(env._h, i, int(s)):
            raise RuntimeError("dmk_reset_one 失败")
    obs = env._snapshot()
    alive = env.alive_mask()
    life = np.zeros(alive.shape, np.int64)
    finished = np.zeros(n, bool)
    lives_done, lives_cens = [], []
    per_game = [None] * n
    steps = 0
    while not finished.all():
        act = policy(obs)[..., None]
        obs, rew, dones, infos = env.step(act)
        new_alive = env.alive_mask()
        steps += 1
        for i in range(n):
            if finished[i]:
                continue
            was = alive[i]
            life[i][was] += 1
            if dones[i]:
                fa = infos["final_alive"][i]
                for a in np.nonzero(was)[0]:
                    (lives_cens if fa[a] else lives_done).append(int(life[i, a]))
                life[i] = 0
                finished[i] = True
                met = {k: float(v[i]) for k, v in infos["metrics"].items()}
                per_game[i] = {"seed": int(seeds[i]), **met}
                continue
            for a in np.nonzero(was & ~new_alive[i])[0]:
                lives_done.append(int(life[i, a]))
                life[i, a] = 0
        alive = new_alive
    env.close()
    fs = env.config.frame_skip if hasattr(env, "config") else 6
    to_s = fs / TICKS_PER_SEC
    ticks = np.array([g["ticks"] for g in per_game])
    kills = np.array([g["kills"] for g in per_game])
    all_lives = np.array(lives_done + lives_cens, float) * to_s
    done_lives = np.array(lives_done, float) * to_s
    out = {
        "games": n, "decision_steps": steps,
        "boss_dead": int(sum(g["boss_dead"] for g in per_game)),
        "truncated": int(sum(g["truncated"] for g in per_game)),
        "student_lives": len(all_lives), "student_lives_censored": len(lives_cens),
        "student_survival_s_mean_all": float(all_lives.mean()) if len(all_lives) else float("nan"),
        "student_survival_s_median_all": float(np.median(all_lives)) if len(all_lives) else float("nan"),
        "student_survival_s_mean_knocked": float(done_lives.mean()) if len(done_lives) else float("nan"),
        "kills_per_min": float(kills.sum() / (ticks.sum() / TICKS_PER_SEC / 60.0)),
        "kills_mean": float(kills.mean()),
        "boss_hits_mean": float(np.mean([g["boss_hits"] for g in per_game])),
        "boss_hits_per_min": float(sum(g["boss_hits"] for g in per_game) / (ticks.sum() / TICKS_PER_SEC / 60.0)),
        "student_hits_mean": float(np.mean([g["student_hits"] for g in per_game])),
        "deployed_mean": float(np.mean([g["deployed"] for g in per_game])),
        "gpa_mean": float(np.mean([g["gpa"] for g in per_game])),
        "ticks_mean": float(ticks.mean()),
    }
    return out, per_game


def eval_c_path(model, seeds, max_ticks, perks, exe):
    inp = {"boss": {"kind": "script"}, "seeds": [int(s) for s in seeds], "max_ticks": max_ticks, "perks": perks,
           "student_tiers": [{"name": "script", "model": None}]}
    if model not in ("still", "random"):
        inp["student_tiers"].append({"name": "model", "model": os.path.abspath(model), "mix": 1000})
    with tempfile.TemporaryDirectory() as td:
        ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f)
        t0 = time.time()
        r = subprocess.run([exe, ip, "-o", op], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit("danmaku_eval 失败（%d）：%s" % (r.returncode, r.stderr))
        with open(op, "r", encoding="utf-8") as f:
            res = json.load(f)
    out = {"wall_s": round(time.time() - t0, 3), "data_source": res.get("data_source"), "tiers": []}
    for t in res["tiers"]:
        m = t["metrics"]
        surv = m["boss_survival_ticks"]
        out["tiers"].append({
            "name": t["name"], "student_policy": t["student_policy"], "student_model_hash": t["student_model_hash"],
            "config_hash": t["config_hash"], "games": m["games"], "boss_dead": m["boss_dead"],
            "truncated": m["truncated"], "kills_total": m["kills_total"],
            "kills_per_min": m["kills_total"] / (sum(g["ticks"] for g in t["games"]) / TICKS_PER_SEC / 60.0),
            "boss_hits_taken_mean": m["boss_hits_taken_mean"], "gpa_mean": m["gpa_mean"],
            "boss_survival_ticks_mean": surv["mean"]})
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, help="UDNN1 文件，或 still / random")
    ap.add_argument("--first-seed", type=int, default=2000001)
    ap.add_argument("--count", type=int, default=64)
    ap.add_argument("--randomize", type=float, default=0.0, help="参数随机化强度（默认 0 = 默认配置）")
    ap.add_argument("--max-ticks", type=int, default=7200)
    ap.add_argument("--no-perks", action="store_true")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--c-eval", action="store_true", help="另跑 danmaku_eval（C 侧加载模型的部署路径）")
    ap.add_argument("--eval-exe", default=os.path.join(ROOT, "build", "train-env",
                                                        "danmaku_eval.exe" if os.name == "nt" else "danmaku_eval"))
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    seeds = list(range(a.first_seed, a.first_seed + a.count))
    policy, pinfo = make_policy(a.model, np.random.RandomState(12345))
    t0 = time.time()
    env_res, games = eval_env_path(policy, seeds, a.randomize, a.max_ticks, not a.no_perks, a.threads)
    res = {"data_source": "AI virtual players (student policy vs script Boss kind 0), not human data",
           "policy": pinfo, "seeds": [seeds[0], seeds[-1]], "randomize": a.randomize, "max_ticks": a.max_ticks,
           "perks": not a.no_perks, "env_path": env_res, "env_path_wall_s": round(time.time() - t0, 2)}
    if a.c_eval:
        res["c_eval"] = eval_c_path(a.model, seeds, a.max_ticks, not a.no_perks, a.eval_exe)
    text = json.dumps(res, ensure_ascii=False, indent=1)
    print(text)
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            f.write(text)
            f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
