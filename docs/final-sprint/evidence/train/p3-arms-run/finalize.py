"""P3 三臂训练结束后的整理（只读训练产物，复制证据与模型，不改训练）。
对每臂：
1. 训练曲线摘要：在 10%,20%,…,100% 进度（更新号 round(k*N/10)）处，取以该更新结尾的 20 次更新窗口均值：
   env_steps（取该更新）、mean_return、entropy、train_use_* 四招接受次数及占比；同时附该点之前最近一次内置评估。
2. 最终模型：models/boss_last.udnn（= 最后一次更新导出）。
3. “最佳”检查点：只按内置评估的 Boss 回报 eval_return 取最大（内置评估固定种子 1000000007、64 环境 × 1 局、
   eval 环境不接对手池（ppo.py 只对训练 env 调 pool.assign），按环境默认学生对手；argmax 确定性；同臂各次评估同种子可比，跨臂规则不同不可直接比）；并列时取更早的更新。不看四招占比。
   只在有导出模型的评估点（eval_every 40 的倍数均是 ckpt_every 20 的倍数，另含最后一次更新）中选。
全部为 AI 虚拟玩家对局，不是真人数据。"""
import csv, hashlib, json, os, shutil, sys
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, *[".."] * 5))
ARMS = ["econ40", "econ80", "ctrl"]
USE = ["ring", "course", "mine", "shower"]

def fl(x):
    try: return float(x)
    except (TypeError, ValueError): return None

def mean(vals):
    vals = [v for v in vals if v is not None]
    return sum(vals) / len(vals) if vals else None

def sha(p):
    h = hashlib.sha256(); h.update(open(p, "rb").read()); return h.hexdigest()

def main():
    out = {}
    md = []
    for arm in ARMS:
        run = os.path.join(ROOT, "tools/train/runs/boss-p3-" + arm)
        rows = list(csv.DictReader(open(os.path.join(run, "log.csv"), newline="", encoding="utf-8")))
        tr = [r for r in rows if fl(r.get("env_steps")) is not None and int(r["update"]) > 0 and r.get("entropy")]
        evals = [r for r in rows if fl(r.get("eval_return")) is not None]
        N = int(json.load(open(os.path.join(run, "summary.json"), encoding="utf-8"))["num_updates"]) \
            if os.path.exists(os.path.join(run, "summary.json")) else int(tr[-1]["update"])
        byu = {int(r["update"]): r for r in tr}
        table = []
        for k in range(1, 11):
            u = round(k * N / 10)
            win = [byu[i] for i in range(u - 19, u + 1) if i in byu]
            uses = [mean([fl(r["train_use_" + s]) for r in win]) for s in USE]
            tot = sum(v for v in uses if v is not None)
            ev = [r for r in evals if int(r["update"]) <= u]
            e = ev[-1] if ev else None
            table.append({"pct": k * 10, "update": u, "env_steps": int(byu[u]["env_steps"]) if u in byu else None,
                          "return_ma20": mean([fl(r["mean_return"]) for r in win]),
                          "entropy_ma20": mean([fl(r["entropy"]) for r in win]),
                          "use_ma20": uses, "share_ma20": [v / tot if tot else None for v in uses],
                          "eval_update": int(e["update"]) if e else None,
                          "eval_return": fl(e["eval_return"]) if e else None,
                          "eval_kills": fl(e["eval_kills"]) if e else None,
                          "eval_ticks": fl(e["eval_ticks"]) if e else None,
                          "eval_boss_dead": fl(e["eval_boss_dead"]) if e else None,
                          "eval_use": [fl(e["eval_use_" + s]) for s in USE] if e else None})
        cand = [r for r in evals if int(r["update"]) > 0 and
                os.path.exists(os.path.join(run, "models", "boss_%05d.udnn" % int(r["update"])))]
        best = max(cand, key=lambda r: (fl(r["eval_return"]), -int(r["update"])))
        bu = int(best["update"])
        mdir = os.path.join(HERE, "models"); os.makedirs(mdir, exist_ok=True)
        final_src = os.path.join(run, "models", "boss_last.udnn")
        final_u = int(tr[-1]["update"])
        final_dst = os.path.join(mdir, "boss-p3-%s_final_u%05d.udnn" % (arm, final_u))
        best_src = os.path.join(run, "models", "boss_%05d.udnn" % bu)
        best_dst = os.path.join(mdir, "boss-p3-%s_best_u%05d.udnn" % (arm, bu))
        shutil.copy2(final_src, final_dst); shutil.copy2(best_src, best_dst)
        same_last = sha(final_src) == sha(os.path.join(run, "models", "boss_%05d.udnn" % final_u))
        edir = os.path.join(HERE, arm); os.makedirs(edir, exist_ok=True)
        for fn in ("args.json", "config.used.json", "launch.json", "log.csv", "summary.json", "train.log"):
            if os.path.exists(os.path.join(run, fn)):
                shutil.copy2(os.path.join(run, fn), os.path.join(edir, fn))
        out[arm] = {"num_updates": N, "last_update": final_u, "last_env_steps": int(tr[-1]["env_steps"]),
                    "time_h": float(tr[-1]["time_s"]) / 3600, "final_model": os.path.relpath(final_dst, ROOT).replace("\\", "/"),
                    "final_sha256": sha(final_dst), "final_equals_last_numbered": same_last,
                    "best_model": os.path.relpath(best_dst, ROOT).replace("\\", "/"), "best_sha256": sha(best_dst),
                    "best_update": bu, "best_eval_return": fl(best["eval_return"]),
                    "best_eval": {k: fl(best[k]) for k in best if k.startswith("eval_") and fl(best[k]) is not None},
                    "best_rule": "max eval_return over eval rows with exported model; tie -> earlier update",
                    "n_eval_candidates": len(cand), "curve": table}
        md.append("\n### %s（%d/%d 次更新，%.2f h）\n" % (arm, final_u, N, out[arm]["time_h"]))
        md.append("| 进度 | 更新 | 步数 | 回报 MA20 | 熵 MA20 | 四招接受次数/局 桃/课/金/淋 | 占比 桃/课/金/淋 | 最近评估(更新) 回报 |")
        md.append("|---|---|---|---|---|---|---|---|")
        for t in table:
            f2 = lambda v, d=2: "—" if v is None else ("%.*f" % (d, v))
            md.append("| %d%% | %d | %s | %s | %s | %s | %s | (%s) %s |" % (
                t["pct"], t["update"], "{:,}".format(t["env_steps"]) if t["env_steps"] else "—",
                f2(t["return_ma20"], 3), f2(t["entropy_ma20"], 3), "/".join(f2(v) for v in t["use_ma20"]),
                "/".join(f2(100 * v, 1) + "%" if v is not None else "—" for v in t["share_ma20"]),
                t["eval_update"], f2(t["eval_return"], 3)))
        md.append("\n最佳检查点：更新 %d，eval_return %.4f（%d 个候选评估点中最大）；最终：更新 %d。" % (
            bu, out[arm]["best_eval_return"], len(cand), final_u))
    json.dump(out, open(os.path.join(HERE, "final_summary.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    open(os.path.join(HERE, "curve_tables.md.txt"), "w", encoding="utf-8").write("\n".join(md) + "\n")
    print("\n".join(md))

if __name__ == "__main__":
    main()
