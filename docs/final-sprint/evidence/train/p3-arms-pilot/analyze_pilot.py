"""汇总 P3 试点 log.csv：训练吞吐（排除评估所在间隔）、每局出招数、内置评估四招接受次数。

用法：python analyze_pilot.py TAG [TAG ...]   （读 tools/train/runs/p3pilot-TAG/log.csv）
吞吐口径：
- sps_cum：最后一行 log 的 sps 列（ppo.py 累计口径，含期间评估/检查点耗时）；
- sps_train：相邻两次更新的 time_s 差的中位数换算（131072 / Δt），剔除紧跟评估行或检查点的间隔——纯“采样 + 更新”速度。
"""
import csv
import json
import statistics
import sys

PAT = ("ring", "course", "mine", "shower")
STEPS = 1024 * 128
out = {}
for tag in sys.argv[1:]:
    path = "tools/train/runs/p3pilot-%s/log.csv" % tag
    rows = list(csv.DictReader(open(path, encoding="utf-8")))
    tr = [r for r in rows if r["update"] != "0" and r["time_s"]]
    ev = [r for r in rows if r["eval_return"]]
    dts = []
    for a, b in zip(tr, tr[1:]):
        if a["eval_return"] or int(a["update"]) % 20 == 0:   # a 行之后做了评估 / 检查点
            continue
        dts.append(float(b["time_s"]) - float(a["time_s"]))
    last = tr[-1]
    eps = sum(int(r["episodes"]) for r in tr)
    # 每局出招数：按完成局数加权平均 train_use_*（每次更新的 train_use_* 是该次完成局的均值）
    use = {}
    for p in PAT:
        num = sum(float(r["train_use_" + p]) * int(r["episodes"]) for r in tr if r["train_use_" + p])
        use[p] = num / eps if eps else float("nan")
    last10 = tr[-10:]
    eps10 = sum(int(r["episodes"]) for r in last10)
    use10 = {p: (sum(float(r["train_use_" + p]) * int(r["episodes"]) for r in last10 if r["train_use_" + p]) / eps10
                 if eps10 else float("nan")) for p in PAT}
    len10 = (sum(float(r["mean_length"]) * int(r["episodes"]) for r in last10 if r["mean_length"]) / eps10
             if eps10 else float("nan"))
    tick10 = (sum(float(r["train_ticks"]) * int(r["episodes"]) for r in last10 if r["train_ticks"]) / eps10
              if eps10 else float("nan"))
    d = {
        "updates": int(last["update"]), "env_steps": int(last["env_steps"]), "time_s": float(last["time_s"]),
        "sps_cum": float(last["sps"]), "sps_train_median": STEPS / statistics.median(dts) if dts else None,
        "n_intervals": len(dts), "episodes_completed": eps,
        "train_use_per_episode_all": use, "train_casts_per_episode_all": sum(use.values()),
        "train_use_per_episode_last10": use10, "train_casts_per_episode_last10": sum(use10.values()),
        "mean_length_last10_decisions": len10, "mean_ticks_last10": tick10,
        "eval": [{"update": int(r["update"]), "eval_return": float(r["eval_return"]),
                  "eval_ticks": float(r["eval_ticks"]), "eval_boss_dead": float(r["eval_boss_dead"]),
                  "eval_use": [round(float(r["eval_use_" + p]), 3) for p in PAT],
                  "eval_casts": round(sum(float(r["eval_use_" + p]) for p in PAT), 3)} for r in ev],
    }
    out[tag] = d
    print("== %s：%d 次更新 %d 步 %.0fs；sps 累计 %.0f，纯训练中位 %.0f（%d 个间隔）；完成 %d 局" % (
        tag, d["updates"], d["env_steps"], d["time_s"], d["sps_cum"], d["sps_train_median"] or 0, len(dts), eps))
    print("   每局出招（全程加权）桃/课/金/淋 = %s，合计 %.2f；末 10 次更新 %s，合计 %.2f；末 10 次平均局长 %.0f 决策步 / %.0f tick" % (
        "/".join("%.2f" % use[p] for p in PAT), d["train_casts_per_episode_all"],
        "/".join("%.2f" % use10[p] for p in PAT), d["train_casts_per_episode_last10"], len10, tick10))
    for e in d["eval"]:
        print("   eval@%d：回报 %.2f，局长 %.0f tick，Boss 死亡 %.2f，四招接受 %s（合计 %.2f）" % (
            e["update"], e["eval_return"], e["eval_ticks"], e["eval_boss_dead"], "/".join("%.2f" % x for x in e["eval_use"]),
            e["eval_casts"]))
json.dump(out, open("build/p3-scratch/pilot_summary_%s.json" % "_".join(sys.argv[1:]), "w", encoding="utf-8"),
          ensure_ascii=False, indent=1)
