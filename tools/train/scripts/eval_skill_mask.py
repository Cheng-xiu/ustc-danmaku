"""招式反事实诊断（任务 CF）。数据全部是 AI 虚拟玩家对局，不是真人数据；只用于评估，不用于训练。

问题：Boss 探索诊断（DIAG）缺“只让 NN 用某几招”的对照，分不清“招式本身弱”与“NN 与脚本瞄准/时机不同”。
做法：训练环境路径、Boss 角色（Boss 由本脚本的 numpy 前向控制），对 Boss 的出招头做动作掩码：
  允许集合 = all / {课表,淋浴} / {桃李苑,金矿} / {桃李苑} / {金矿}（主口径：“不出招”恒允许，环境的可用位掩码照常叠加）。
补充口径 +force：只要允许集合里有可用招式就不许“不出招”（冒烟发现主口径下 NN 的“不出招”logit 常压过被允许的招式，argmax 退化为不出招）。
被掩掉的招式 logit 置 -inf 后：argmax 口径取最大；sample 口径对剩余项重新归一后 softmax 采样。
移动头、瞄准头、强化选择（环境 perk_pick=boss_ai）一律不变。
为了确认掩码真的生效：Python 侧统计每种招式被“选中”的次数，并与 C 环境的接受次数（use_*）核对，
被掩掉的招式两者都必须为 0，否则脚本直接报错退出。

学生一侧（Boss 角色环境里学生由 C 驱动，恒 argmax，不能采样）：t0 = 脚本学生（student_mix=0），t2/t4 = 学生模型（student_mix=1000）。
因此“学生采样”口径在本环境不可用，改用三个口径：
  rand0.25-argmax  参数随机化 0.25（围绕补丁值），Boss 出招 argmax；
  rand0.25-sample  参数随机化 0.25，Boss 出招采样（numpy RandomState(--sample-seed)）；
  sample           不随机化，Boss 出招采样（主要靠 Boss 采样制造局间差异）。
脚本 Boss（script/skilled）对照：t2/t4 用学生角色环境（学生 argmax，rand0.25），与 rand0.25-argmax 同口径；t0 用部署路径 danmaku_eval。
注意：Boss 角色与学生角色环境里同一世界种子的参数随机化抽签不一定相同，所以 NN 掩码格与脚本 Boss 的配对差只按世界种子配对，
不保证参数抽签逐位相同；同一模型同一口径内的各掩码格之间配对是严格的（同世界种子、同参数抽签）。

偏差提醒：掩码后的策略不是为该招式集合训练的（其余动作头仍按“可用全部四招”学到的节奏与位置行动），效率会被低估。

用法（仓库根目录）：
    .venv/Scripts/python.exe tools/train/scripts/eval_skill_mask.py --out tools/train/runs/boss-v7-diag/eval_mask.json --threads 4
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

from tools.train import danmaku_vec, udnn  # noqa: E402
from tools.train.scripts import eval_boss_watch as ew  # noqa: E402
from tools.train.scripts import eval_student as es  # noqa: E402
from tools.train.scripts import eval_tiers as et  # noqa: E402

PATTERNS = ("ring", "course", "mine", "shower")  # 技能头下标 1..4
NAMES = {"ring": "桃李苑", "course": "课表", "mine": "金矿", "shower": "淋浴"}
MASKS = {  # 允许的招式下标（1..4）；“不出招”（0）恒允许
    "all": (1, 2, 3, 4), "course+shower": (2, 4), "ring+mine": (1, 3), "ring": (1,), "mine": (3,)}
NN = [("b2", "tools/train/runs/boss-b2/models/boss_02289.udnn"),
      ("v7fresh", "tools/train/runs/boss-v7-fresh/models/boss_01145.udnn")]
SCRIPTS = ("script", "skilled")
TIERS = {"t2": ew.TIERS[0][1], "t4": ew.TIERS[1][1]}
CALIBERS = (("rand0.25-argmax", 0.25, False), ("rand0.25-sample", 0.25, True), ("sample", 0.0, True))
VARIANTS = [(k, False) for k in MASKS] + [(k, True) for k in MASKS]  # 第二组：强制出招（补充口径）
MOVE_D, SKILL_D, AIM_D = 9, 5, 16
BOOT = 10000


def load_boss(path):
    with open(path, "rb") as f:
        m = udnn.read_udnn(f.read())
    if m.role != udnn.ROLE_BOSS:
        raise SystemExit("模型角色不是 Boss：%s" % path)
    return m


def run_cell(boss, label, mask_key, force, tier, rnd, sample, seeds, a):
    """Boss 角色环境：numpy Boss + 出招掩码。返回 (每局指标列表, 掩码核对统计)。"""
    allowed = np.zeros(SKILL_D, bool)
    allowed[0] = True
    for s in MASKS[mask_key]:
        allowed[s] = True
    n = len(seeds)
    kw = dict(threads=a.threads, max_ticks=a.max_ticks, perks=True, randomize=rnd, auto_reset=False, patch=a.patch)
    if tier == "t0":
        kw["student_mix"] = 0
    else:
        kw["opponent"] = os.path.join(ew.TIER_DIR, TIERS[tier])
        kw["student_mix"] = 1000
    env = danmaku_vec.DanmakuVecEnv("boss", n, seed=0, **kw)
    lib = env._lib
    for i, s in enumerate(seeds):
        if not lib.dmk_reset_one(env._h, i, int(s)):
            raise RuntimeError("dmk_reset_one 失败")
    obs = env._snapshot()
    env_mask = env.action_mask()
    rng = np.random.RandomState(a.sample_seed + (0 if rnd == 0 else 1)) if sample else None
    finished = np.zeros(n, bool)
    per_game = [None] * n
    chosen = np.zeros(SKILL_D, np.int64)  # 每个技能头取值被选中的次数（只计未结束的环境）
    while not finished.all():
        o = obs[:, 0, :]
        lg = udnn.forward(boss, o)
        move = np.argmax(lg[0], axis=-1)
        aim = np.argmax(lg[2], axis=-1)
        sk = lg[1].astype(np.float64)
        ok = env_mask[:, 0, MOVE_D:MOVE_D + SKILL_D] & allowed[None, :]
        ok[:, 0] = True
        if force:  # 补充口径：只要允许集合里有可用招式就不允许“不出招”（原口径下 NN 的“不出招”logit 常压过被允许的招式）
            ok[:, 0] = ~ok[:, 1:].any(axis=1)
        sk = np.where(ok, sk, -np.inf)
        if sample:
            z = sk - sk.max(axis=1, keepdims=True)
            p = np.exp(z)
            p /= p.sum(axis=1, keepdims=True)
            u = rng.random_sample((n, 1))
            skill = np.minimum((p.cumsum(axis=1) < u).sum(axis=1), SKILL_D - 1)
        else:
            skill = np.argmax(sk, axis=1)
        live = ~finished
        for s in range(SKILL_D):
            chosen[s] += int(((skill == s) & live).sum())
        act = np.stack([move, skill, aim], axis=1).astype(np.int32)[:, None, :]
        obs, rew, dones, infos = env.step(act)
        env_mask = env.action_mask()
        for i in range(n):
            if finished[i] or not dones[i]:
                continue
            finished[i] = True
            per_game[i] = {"seed": int(seeds[i]), **{k: float(v[i]) for k, v in infos["metrics"].items()}}
    env.close()
    use = np.array([sum(g["use_" + p] for g in per_game) for p in PATTERNS])
    for s in range(1, SKILL_D):
        if not allowed[s] and (chosen[s] != 0 or use[s - 1] != 0):
            raise SystemExit("掩码失效：%s/%s 被掩掉的招式 %s 被选中 %d 次、接受 %d 次" % (
                label, mask_key, PATTERNS[s - 1], chosen[s], use[s - 1]))
    chk = {"chosen_by_head": [int(x) for x in chosen], "accepted_by_pattern": [int(x) for x in use],
           "masked_out": [PATTERNS[s - 1] for s in range(1, SKILL_D) if not allowed[s]],
           "masked_out_chosen_total": int(sum(chosen[s] for s in range(1, SKILL_D) if not allowed[s])),
           "masked_out_accepted_total": int(sum(use[s - 1] for s in range(1, SKILL_D) if not allowed[s]))}
    return per_game, chk


def script_env_cell(preset, tier, rnd, sample, seeds, a):
    """脚本 Boss 对 t2/t4：学生角色环境（学生 argmax 或 softmax 采样），返回每局指标。"""
    policy = et.make_policy(os.path.join(ew.TIER_DIR, TIERS[tier]), a.sample_seed if sample else None)
    orig = es.DanmakuVecEnv
    es.DanmakuVecEnv = functools.partial(danmaku_vec.DanmakuVecEnv, patch=a.patch, boss_preset=preset)
    try:
        _, g = es.eval_env_path(policy, seeds, rnd, a.max_ticks, True, a.threads)
    finally:
        es.DanmakuVecEnv = orig
    return g


def script_deploy_t0(preset, params, seeds, a):
    """脚本 Boss 对 t0（部署路径 danmaku_eval）。能量利用 = 总击倒 / 总能量 ×100（汇总口径）。"""
    inp = {"boss": {"kind": "script", "preset": preset}, "seeds": seeds, "max_ticks": a.max_ticks, "perks": True,
           "field": [960, 720], "params": params, "patch_version": 7, "threads": a.threads,
           "student_tiers": [{"name": "t0", "model": None}]}
    with tempfile.TemporaryDirectory() as td:
        ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f)
        r = subprocess.run([os.path.abspath(a.eval_exe), ip, "-o", op], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit("danmaku_eval 失败：%s" % r.stderr)
        with open(op, "r", encoding="utf-8") as f:
            res = json.load(f)
    t = res["tiers"][0]
    g, pt = t["games"], t["metrics"]["patterns"]
    en = sum(pt[p]["energy_spent"] for p in PATTERNS)
    kills = sum(x["kills"] for x in g)
    games = [{"seed": x["seed"], "kills": x["kills"], "ticks": x["ticks"], "boss_dead": int(bool(x["boss_dead"])),
              "boss_hits": x["boss_hits_taken"], **{"use_" + p: pt[p]["accepted"] / len(g) for p in PATTERNS}} for x in g]
    return games, (100.0 * kills / en if en > 0 else 0.0)


def pack(games, pooled_k100=None):
    kills = np.array([g["kills"] for g in games], float)
    ticks = np.array([g["ticks"] for g in games], float)
    dead = np.array([g["boss_dead"] for g in games], float)
    k100 = np.array([g.get("kills_per_100_energy", np.nan) for g in games], float)
    use = {p: float(np.mean([g["use_" + p] for g in games])) for p in PATTERNS}
    sig = {(g["kills"], g["ticks"], g["boss_dead"], g["boss_hits"]) for g in games}
    out = {"games": len(games), "distinct_games": len(sig),
           "kills_per_min": float(kills.sum() / (ticks.sum() / 3600.0)), "boss_dead_frac": float(dead.mean()),
           "accepted_per_game": use, "per_game_kpm": [float(x) for x in kills / ticks * 3600.0],
           "per_game_dead": [float(x) for x in dead], "per_game_kills": [int(x) for x in kills],
           "per_game_ticks": [int(x) for x in ticks]}
    if not np.isnan(k100).any():
        out["kills_per_100_energy_mean"] = float(k100.mean())
        out["per_game_k100"] = [float(x) for x in k100]
    if pooled_k100 is not None:
        out["kills_per_100_energy_pooled"] = float(pooled_k100)
    return out


def analyze(path):
    """读 eval_mask.json：逐格汇总表 + 逐种子配对差与自助法 95% 区间（markdown 输出到标准输出，同时写 *_paired.json）。"""
    d = json.load(open(path, encoding="utf-8"))
    rng = np.random.RandomState(20261209)
    pj = {}

    def boot(x):
        x = np.asarray(x, float)
        b = x[rng.randint(0, len(x), (BOOT, len(x)))].mean(1)
        return float(x.mean()), float(np.percentile(b, 2.5)), float(np.percentile(b, 97.5))

    def cell(lab, cal, t, mk):
        return d["nn"][lab][cal][t][mk]

    def sref(pr, cal, t):
        sc = d["script"][pr]
        if t == "t0":
            return sc["deploy"]["t0"]
        k = [k for k in sc if k.startswith(cal.split("-")[0] if cal.startswith("rand") else "sample")][0]
        return sc[k][t]

    print("## 各掩码格汇总（AI 虚拟玩家数据，64 局/格）\n")
    print("| 模型 | 口径 | 学生 | 允许集合 | 击倒/分 | Boss 死亡率 | 每百能量击倒 | 每局接受 桃/课/矿/淋 | 有效不同局 |")
    print("|---|---|---|---|---|---|---|---|---|")
    for lab in d["nn"]:
        for cal in [k for k in d["nn"][lab] if k != "model"]:
            for t in ("t0", "t2", "t4"):
                for mk, s in d["nn"][lab][cal][t].items():
                    print("| %s | %s | %s | %s | %.2f | %.3f | %.2f | %s | %d |" % (
                        lab, cal, t, mk, s["kills_per_min"], s["boss_dead_frac"], s["kills_per_100_energy_mean"],
                        "/".join("%.1f" % s["accepted_per_game"][p] for p in PATTERNS), s["distinct_games"]))
    print("\n## 脚本 Boss 对照\n")
    print("| Boss | 口径 | 学生 | 击倒/分 | Boss 死亡率 | 每百能量击倒 | 每局接受 桃/课/矿/淋 | 有效不同局 |")
    print("|---|---|---|---|---|---|---|---|")
    for pr, sc in d["script"].items():
        for cal, ts in sc.items():
            for t, s in ts.items():
                k100 = s.get("kills_per_100_energy_mean", s.get("kills_per_100_energy_pooled", float("nan")))
                print("| %s | %s | %s | %.2f | %.3f | %.2f%s | %s | %d |" % (
                    pr, cal, t, s["kills_per_min"], s["boss_dead_frac"], k100, "(汇总)" if "kills_per_100_energy_pooled" in s else "",
                    "/".join("%.1f" % s["accepted_per_game"][p] for p in PATTERNS), s["distinct_games"]))
    print("\n## 逐种子配对差（均值 [95% 自助法区间]）\n")
    print("| 模型 | 口径 | 学生 | 对比 | 击倒/分差 | Boss 死亡率差 | 每百能量击倒差 |")
    print("|---|---|---|---|---|---|---|")

    def row(lab, cal, t, name, A, B):
        o = []
        for key in ("per_game_kpm", "per_game_dead", "per_game_k100"):
            if key in A and key in B:
                o.append(boot(np.array(A[key]) - np.array(B[key])))
            else:
                o.append(None)
        pj["%s/%s/%s/%s" % (lab, cal, t, name)] = {"kpm": o[0], "dead": o[1], "k100": o[2]}
        f = lambda r, w: "n/a" if r is None else ("%%+.%df [%%+.%df, %%+.%df]" % (w, w, w)) % r
        print("| %s | %s | %s | %s | %s | %s | %s |" % (lab, cal, t, name, f(o[0], 2), f(o[1], 3), f(o[2], 2)))

    for lab in d["nn"]:
        for cal in [k for k in d["nn"][lab] if k != "model"]:
            for t in ("t0", "t2", "t4"):
                c = d["nn"][lab][cal][t]
                row(lab, cal, t, "ring+mine - all（主口径）", c["ring+mine"], c["all"])
                row(lab, cal, t, "course+shower - all（主口径）", c["course+shower"], c["all"])
                row(lab, cal, t, "ring+mine+F - course+shower+F", c["ring+mine+force"], c["course+shower+force"])
                row(lab, cal, t, "ring+mine+F - all+F", c["ring+mine+force"], c["all+force"])
                row(lab, cal, t, "ring+F - mine+F", c["ring+force"], c["mine+force"])
                if cal == "rand0.25-argmax":
                    for pr in d["script"]:
                        ref = sref(pr, cal, t)
                        row(lab, cal, t, "ring+mine+F - %s Boss" % pr, c["ring+mine+force"], ref)
                        row(lab, cal, t, "course+shower+F - %s Boss" % pr, c["course+shower+force"], ref)
                        row(lab, cal, t, "all（主口径） - %s Boss" % pr, c["all"], ref)
    json.dump(pj, open(path.replace(".json", "_paired.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=None)
    ap.add_argument("--patch", default="tools/train/runs/boss-b2/patch_v7.json")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--max-ticks", type=int, default=10800)
    ap.add_argument("--sample-seed", type=int, default=20261209)
    ap.add_argument("--count", type=int, default=64)
    ap.add_argument("--eval-exe", default=os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe"))
    ap.add_argument("--skip-scripts", action="store_true")
    ap.add_argument("--analyze", help="只分析已有 eval_mask.json（打印 markdown，写 *_paired.json），不评估")
    a = ap.parse_args()
    if a.analyze:
        analyze(a.analyze)
        return
    a.threads = min(a.threads, 4)  # adapt-main 在后台运行，最多 4 线程
    seeds = list(range(2000001, 2000001 + a.count))
    params = [[k, v] for k, v in danmaku_vec.load_patch_pairs(a.patch)]
    out = {"data_source": "AI virtual players, not human data", "seeds": [seeds[0], seeds[-1]], "patch": a.patch,
           "patch_version": 7, "max_ticks": a.max_ticks, "sample_seed": a.sample_seed,
           "masks": {k: [NAMES[PATTERNS[s - 1]] for s in v] for k, v in MASKS.items()}, "nn": {}, "script": {}}
    t_all = time.time()
    if not a.skip_scripts:
        for pr in SCRIPTS:
            c = out["script"].setdefault(pr, {})
            g, pooled = script_deploy_t0(pr, params, seeds, a)
            c.setdefault("deploy", {})["t0"] = pack(g, pooled)
            print("[script %s deploy t0] kpm %.2f 死 %.3f k100(汇总) %.2f" % (
                pr, c["deploy"]["t0"]["kills_per_min"], c["deploy"]["t0"]["boss_dead_frac"], pooled), flush=True)
            for cal, rnd, smp in (("rand0.25-argmax", 0.25, False), ("sample", 0.0, True)):
                for t in TIERS:
                    s = pack(script_env_cell(pr, t, rnd, smp, seeds, a))
                    c.setdefault(cal + "(学生" + ("采样" if smp else "argmax") + ")", {})[t] = s
                    print("[script %s %s %s] kpm %.2f 死 %.3f k100 %.2f 不同局 %d" % (
                        pr, cal, t, s["kills_per_min"], s["boss_dead_frac"], s["kills_per_100_energy_mean"],
                        s["distinct_games"]), flush=True)
    for lab, path in NN:
        boss = load_boss(os.path.join(ROOT, path))
        c = out["nn"].setdefault(lab, {"model": path})
        for cal, rnd, smp in CALIBERS:
            for t in ("t0", "t2", "t4"):
                for mk, force in VARIANTS:
                    t0 = time.time()
                    g, chk = run_cell(boss, lab, mk, force, t, rnd, smp, seeds, a)
                    s = pack(g)
                    s["mask_check"] = chk
                    c.setdefault(cal, {}).setdefault(t, {})[mk + ('+force' if force else '')] = s
                    print("[%s %s %s %-13s] kpm %6.2f 死 %.3f k100 %5.2f 接受 %s 不同局 %2d 掩掉被选 %d/接受 %d (%.0fs)" % (
                        lab, cal, t, mk + ("+F" if force else ""), s["kills_per_min"], s["boss_dead_frac"], s["kills_per_100_energy_mean"],
                        "/".join("%.1f" % s["accepted_per_game"][p] for p in PATTERNS), s["distinct_games"],
                        chk["masked_out_chosen_total"], chk["masked_out_accepted_total"], time.time() - t0), flush=True)
    out["wall_s"] = time.time() - t_all
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print("写入 %s（%.0fs）" % (a.out, out["wall_s"]))


if __name__ == "__main__":
    main()
