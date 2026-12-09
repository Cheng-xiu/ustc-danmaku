"""学生 AI 档位定档评估（任务 TRI）。数据全部是 AI 虚拟玩家对局，不是真人数据。

统一口径：留出世界种子 2000001–2000064、场地 960×720、强化开、默认配置（--randomize 0）、
时限 10800 tick（3 分钟，用来统计“Boss 3 分钟内被击倒的比例”）。对每个候选学生模型、每个 Boss 对手：

* 训练环境路径（danmaku_vec，auto_reset 关，numpy 前向 argmax，与部署推理一致）：
  学生平均存活（秒，截断仍活着的按截断计）、学生每局命中 Boss、Boss 每分钟击倒、Boss 3 分钟内被击倒的比例、
  有效不同局数（按每局 ticks/kills/boss_hits/student_hits/boss_dead/perk_picks/deployed 去重）；
* 部署路径（danmaku_eval，可选 --c-eval）：同一批种子，C 核心挂接点加载同一 UDNN1（mix 1000），
  另含核心脚本学生（t0“第0届·旁听生”）作对照；部署路径不给存活时间。

Boss 对手写法：脚本强度预设名（novice/casual/skilled/script），或 `标签=路径.udnn`（NN Boss，
训练环境用 set_opponent 逐环境装载，部署路径用 boss.kind=model）。
NN Boss 对 NN 学生两边都是确定性 argmax，只靠强化抽签分散，有效不同局数远少于种子数（见 tools/train/README.md）。
因此 NN 对手另跑两种分散口径（--nn-variants）：
  rand<r>   参数随机化强度 r（学生仍 argmax，与部署推理一致；每个种子一套随机参数，同一种子可复现）；
  sample    学生按 softmax 采样动作（numpy RandomState(--sample-seed)，评估的是同一网络的随机化版本）。

用法（仓库根目录）：
    .venv/Scripts/python.exe tools/train/scripts/eval_tiers.py --out tools/train/runs/tiers/eval_tiers.json \\
        --candidate s1_00080=tools/train/runs/student-s1/models/student_00080.udnn ... \\
        --opponent casual --opponent skilled --opponent b1_02560=tools/train/runs/tiers/boss_b1_02560.udnn --c-eval
"""
from __future__ import annotations

import argparse
import functools
import json
import math
import os
import subprocess
import sys
import tempfile
import time

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, ROOT)

PRESETS = ("novice", "casual", "skilled", "script")
TICKS_PER_SEC = 60.0
SIG_KEYS = ("ticks", "kills", "boss_hits", "student_hits", "boss_dead", "perk_picks", "deployed")


def parse_opponent(spec: str):
    """返回 (标签, 预设名或 None, 模型路径或 None)。"""
    if spec in PRESETS:
        return spec, spec, None
    if "=" in spec:
        label, path = spec.split("=", 1)
    else:
        label, path = os.path.splitext(os.path.basename(spec))[0], spec
    return label, None, path


def distinct_games(games, keys=SIG_KEYS) -> int:
    """按每局结果签名去重后的局数（NN 对 NN 确定性时用来报告有效样本量）。"""
    return len({tuple(round(float(g[k]), 4) for k in keys if k in g) for g in games})


def make_policy(model_path: str, sample_seed=None):
    """argmax（部署口径）或 softmax 采样的学生策略。"""
    from tools.train import udnn
    with open(model_path, "rb") as f:
        m = udnn.read_udnn(f.read())
    if m.role != udnn.ROLE_STUDENT:
        raise SystemExit("模型角色不是学生：%s" % model_path)
    rng = np.random.RandomState(sample_seed) if sample_seed is not None else None

    def act(obs):
        n, a, d = obs.shape
        logits = udnn.forward(m, obs.reshape(n * a, d))[0].astype(np.float64)
        if rng is None:
            return udnn.argmax_first(logits).reshape(n, a).astype(np.int32)
        z = logits - logits.max(axis=1, keepdims=True)
        p = np.exp(z)
        p /= p.sum(axis=1, keepdims=True)
        u = rng.random_sample((n * a, 1))
        return np.minimum((p.cumsum(axis=1) < u).sum(axis=1), p.shape[1] - 1).reshape(n, a).astype(np.int32)

    return act


def env_eval(model_path, opponent, seeds, max_ticks=10800, randomize=0.0, threads=4, perks=True, sample_seed=None):
    """训练环境路径评估一个学生模型对一个 Boss 对手。返回 (汇总, 每局列表)。"""
    from tools.train import danmaku_vec
    from tools.train.scripts import eval_student as es
    _, preset, boss_path = parse_opponent(opponent) if isinstance(opponent, str) else opponent
    policy = make_policy(model_path, sample_seed)
    kw = {"boss_preset": preset} if preset else {"opponent": os.path.abspath(boss_path)}
    orig = es.DanmakuVecEnv
    es.DanmakuVecEnv = functools.partial(danmaku_vec.DanmakuVecEnv, **kw)
    try:
        res, games = es.eval_env_path(policy, seeds, randomize, max_ticks, perks, threads)
    finally:
        es.DanmakuVecEnv = orig
    want = danmaku_vec.preset_index(preset) if preset else -1
    if not all(int(g["boss_preset"]) == want for g in games):
        raise RuntimeError("对局的 Boss 预设与要求不符（要 %d）" % want)
    res = dict(res)
    res["boss_dead_frac"] = res["boss_dead"] / float(res["games"])
    res["distinct_games"] = distinct_games(games)
    res["per_game"] = {"boss_hits": [int(g["boss_hits"]) for g in games], "kills": [int(g["kills"]) for g in games],
                       "ticks": [int(g["ticks"]) for g in games], "boss_dead": [int(g["boss_dead"]) for g in games]}
    return res, games


def c_eval(models, opponent, seeds, max_ticks, exe, perks=True):
    """部署路径：danmaku_eval 一次跑完 脚本学生 + 各候选模型（mix 1000）。models: [(标签, 路径)]。"""
    label, preset, boss_path = parse_opponent(opponent)
    boss = {"kind": "script", "preset": preset} if preset else {"kind": "model", "model": os.path.abspath(boss_path)}
    inp = {"boss": boss, "seeds": [int(s) for s in seeds], "max_ticks": max_ticks, "perks": perks,
           "field": [960, 720], "student_tiers": [{"name": "script", "model": None}] + [
               {"name": n, "model": os.path.abspath(p), "mix": 1000} for n, p in models]}
    with tempfile.TemporaryDirectory() as td:
        ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f)
        r = subprocess.run([os.path.abspath(exe), ip, "-o", op], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit("danmaku_eval 失败（%d）：%s" % (r.returncode, r.stderr))
        with open(op, "r", encoding="utf-8") as f:
            res = json.load(f)
    out = {}
    for t in res["tiers"]:
        m, g = t["metrics"], t["games"]
        ticks = sum(x["ticks"] for x in g)
        out[t["name"]] = {
            "student_policy": t["student_policy"], "student_model_hash": t["student_model_hash"],
            "games": m["games"], "boss_dead": m["boss_dead"], "boss_dead_frac": m["boss_dead"] / float(m["games"]),
            "kills_per_min": m["kills_total"] / (ticks / TICKS_PER_SEC / 60.0),
            "boss_hits_mean": m["boss_hits_taken_mean"],
            "boss_hits_per_min": sum(x["boss_hits_taken"] for x in g) / (ticks / TICKS_PER_SEC / 60.0),
            "gpa_mean": m["gpa_mean"], "ticks_mean": ticks / max(len(g), 1),
            "distinct_games": distinct_games(g, ("ticks", "kills", "boss_hits_taken", "boss_dead", "perk_picks", "deployed")),
            "per_game": {"boss_hits": [int(x["boss_hits_taken"]) for x in g], "kills": [int(x["kills"]) for x in g],
                         "ticks": [int(x["ticks"]) for x in g], "boss_dead": [int(bool(x["boss_dead"])) for x in g]}}
    return {"boss": res["setup"].get("boss_preset") or label, "boss_model_hash": res["setup"].get("boss_model_hash"),
            "tiers": out}


def welch_p(a, b) -> float:
    """两样本 Welch t 检验的双侧 p（正态近似，n=64 时足够）；两边都无方差且均值相同返回 1。"""
    a, b = np.asarray(a, float), np.asarray(b, float)
    va, vb = a.var(ddof=1) / len(a), b.var(ddof=1) / len(b)
    if va + vb == 0:
        return 1.0 if a.mean() == b.mean() else 0.0
    z = abs(a.mean() - b.mean()) / math.sqrt(va + vb)
    return math.erfc(z / math.sqrt(2.0))


def prop_p(x1, n1, x2, n2) -> float:
    """两比例 z 检验的双侧 p（合并方差）。"""
    p = (x1 + x2) / float(n1 + n2)
    se = math.sqrt(p * (1 - p) * (1.0 / n1 + 1.0 / n2))
    if se == 0:
        return 1.0
    return math.erfc(abs(x1 / n1 - x2 / n2) / se / math.sqrt(2.0))


def adjacent_tests(out, tiers):
    """相邻档（按给定顺序）在每个对手列上的差异检验：每局命中（Welch）与 Boss 3 分钟内倒下比例（两比例 z）。
    注意：同一种子两档对局不是独立样本，这里按独立样本近似，只用来提示“差异是否明显”。"""
    res = []
    for (ta, ma), (tb, mb) in zip(tiers, tiers[1:]):
        for path, table in (("env", out["env_path"]), ("deploy", None)):
            cols = list(out["env_path"][ma].keys()) if path == "env" else list(out["c_eval"].keys())
            for col in cols:
                ra = table[ma][col] if path == "env" else out["c_eval"][col]["tiers"][ma]
                rb = table[mb][col] if path == "env" else out["c_eval"][col]["tiers"][mb]
                ga, gb = ra["per_game"], rb["per_game"]
                res.append({"pair": "%s(%s)->%s(%s)" % (ta, ma, tb, mb), "path": path, "opponent": col,
                            "hits_mean": [ra["boss_hits_mean"], rb["boss_hits_mean"]],
                            "hits_p": round(welch_p(ga["boss_hits"], gb["boss_hits"]), 4),
                            "boss_dead": [ra["boss_dead"], rb["boss_dead"]],
                            "boss_dead_p": round(prop_p(sum(ga["boss_dead"]), len(ga["boss_dead"]),
                                                        sum(gb["boss_dead"]), len(gb["boss_dead"])), 4)})
    return res


def difficulty(rows, opponents):
    """综合难度（越大学生越难对付）：每个对手上 0.5×命中/分钟/候选最大值 + 0.5×存活/候选最大值，再对对手取平均。"""
    score = {}
    for opp in opponents:
        hp = max(r[opp]["boss_hits_per_min"] for r in rows.values()) or 1.0
        sv = max(r[opp]["student_survival_s_mean_all"] for r in rows.values()) or 1.0
        for name, r in rows.items():
            s = 0.5 * r[opp]["boss_hits_per_min"] / hp + 0.5 * r[opp]["student_survival_s_mean_all"] / sv
            score.setdefault(name, []).append(s)
    return {k: float(np.mean(v)) for k, v in score.items()}


def main() -> int:
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--candidate", action="append", required=True, help="标签=学生 UDNN1 路径，可重复")
    ap.add_argument("--opponent", action="append", required=True, help="预设名或 标签=Boss UDNN1 路径，可重复")
    ap.add_argument("--nn-variants", nargs="*", default=["rand0.25", "sample"],
                    help="NN Boss 对手额外的分散口径：rand<r> / sample")
    ap.add_argument("--sample-seed", type=int, default=20261209)
    ap.add_argument("--first-seed", type=int, default=2000001)
    ap.add_argument("--count", type=int, default=64)
    ap.add_argument("--max-ticks", type=int, default=10800)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--c-eval", action="store_true")
    ap.add_argument("--eval-exe", default=os.path.join(ROOT, "build", "train-env",
                                                        "danmaku_eval.exe" if os.name == "nt" else "danmaku_eval"))
    ap.add_argument("--out", required=True)
    ap.add_argument("--tiers", default=None,
                    help="选定的档位顺序（只用于相邻档差异检验），如 t1=s1_00080,t2=s1_00960,t3=s2_00400,t4=s2_02289")
    a = ap.parse_args()
    seeds = list(range(a.first_seed, a.first_seed + a.count))
    cands = [tuple(c.split("=", 1)) for c in a.candidate]
    opps = [parse_opponent(o) for o in a.opponent]
    out = {"data_source": "AI virtual players (student policy vs script Boss presets / NN Boss), not human data",
           "seeds": [seeds[0], seeds[-1]], "field": [960, 720], "perks": True, "max_ticks": a.max_ticks,
           "lib": os.environ.get("DANMAKU_ENV_LIB"), "eval_exe": a.eval_exe if a.c_eval else None,
           "candidates": {n: p.replace("\\", "/") for n, p in cands},
           "opponents": {lab: (pre or bp.replace("\\", "/")) for lab, pre, bp in opps},
           "env_path": {}, "c_eval": {}}
    columns = []
    for lab, pre, bp in opps:
        variants = [("", 0.0, None)]
        if bp:
            for v in a.nn_variants:
                if v == "sample":
                    variants.append(("@sample", 0.0, a.sample_seed))
                elif v.startswith("rand"):
                    variants.append(("@" + v, float(v[4:]), None))
                else:
                    raise SystemExit("未知 --nn-variants：%s" % v)
        for suffix, rnd, sseed in variants:
            col = lab + suffix
            columns.append(col)
            for name, path in cands:
                t0 = time.time()
                res, _ = env_eval(path, (lab, pre, bp), seeds, a.max_ticks, rnd, a.threads, True, sseed)
                res.update({"randomize": rnd, "student_action": "sample" if sseed is not None else "argmax",
                            "wall_s": round(time.time() - t0, 1)})
                out["env_path"].setdefault(name, {})[col] = res
                print("[env %-14s vs %-16s] 存活 %6.1fs | 命中/局 %.3f | 命中/分 %.3f | 击倒/分 %.2f | "
                      "Boss 3 分钟内倒 %2d/%d | 不同局 %d (%.1fs)" % (
                          name, col, res["student_survival_s_mean_all"], res["boss_hits_mean"],
                          res["boss_hits_per_min"], res["kills_per_min"], res["boss_dead"], res["games"],
                          res["distinct_games"], res["wall_s"]), flush=True)
        if a.c_eval:
            ce = c_eval(cands, a.opponent[[o[0] for o in opps].index(lab)], seeds, a.max_ticks, a.eval_exe)
            out["c_eval"][lab] = ce
            for name, t in ce["tiers"].items():
                print("[c   %-14s vs %-16s] 命中/局 %.3f | 击倒/分 %.2f | Boss 3 分钟内倒 %2d/%d | 不同局 %d" % (
                    name, lab, t["boss_hits_mean"], t["kills_per_min"], t["boss_dead"], t["games"],
                    t["distinct_games"]), flush=True)
    base_cols = [o[0] for o in opps if o[1]] + [o[0] + "@" + a.nn_variants[0] if (o[2] and a.nn_variants) else o[0]
                                                 for o in opps if o[2]]
    out["difficulty_columns"] = base_cols
    out["difficulty"] = difficulty(out["env_path"], base_cols)
    out["difficulty_note"] = ("每个对手列：0.5×学生命中 Boss 每分钟/候选最大值 + 0.5×学生平均存活/候选最大值，"
                              "再对列取平均；越大学生越难对付（对人类 Boss 越难）")
    for name, d in sorted(out["difficulty"].items(), key=lambda kv: kv[1]):
        print("[difficulty] %-14s %.4f" % (name, d))
    if a.tiers and a.c_eval:
        tiers = [tuple(x.split("=", 1)) for x in a.tiers.split(",")]
        out["tiers"] = dict(tiers)
        out["adjacent_tests"] = adjacent_tests(out, tiers)
        out["adjacent_note"] = "同一批种子，按独立样本近似；p 只作差异是否明显的提示"
        for t in out["adjacent_tests"]:
            print("[adjacent] %-36s %-6s %-18s 命中/局 %.3f->%.3f p=%.3f | Boss 倒 %d->%d p=%.3f" % (
                t["pair"], t["path"], t["opponent"], t["hits_mean"][0], t["hits_mean"][1], t["hits_p"],
                t["boss_dead"][0], t["boss_dead"][1], t["boss_dead_p"]))
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
