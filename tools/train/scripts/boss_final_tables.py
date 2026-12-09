"""由 eval_boss_final.json 生成 Markdown 表（任务 BFE）。用法：python boss_final_tables.py eval_boss_final.json"""
import json, sys
P = ("ring", "course", "mine", "shower")
d = json.load(open(sys.argv[1], encoding="utf-8"))
def row(lab, s):
    return "| %s | %.2f | %.0f | %d/%d | %.2f | %s | %s | %.3f | %d |" % (
        lab, s["kills_per_min"], s["kills_median"], s["boss_dead"], s["games"], s["boss_hits_mean"],
        "/".join("%.1f" % s["accepted"][p] for p in P), "/".join("%.0f%%" % (100 * s["energy_share"][p]) for p in P),
        s["reject_rate"], s["distinct_games"])
H = "| Boss/口径 | 击倒/分 | 3 分钟击倒中位 | Boss 死亡 | Boss 受击/局 | 接受次数/局（桃李苑/课表/金矿/淋浴） | 能量占比 | 拒绝率 | 不同局 |\n|---|---|---|---|---|---|---|---|---|"
for t in ("t0", "t1", "t2", "t3", "t4"):
    print("\n**学生 %s（部署路径 danmaku_eval，确定性）**\n\n%s" % (t, H))
    for b in d["deploy"]:
        print(row(b, d["deploy"][b]["tiers"][t]))
for t in ("t1", "t2", "t3", "t4"):
    for v in ("rand0.25", "sample"):
        print("\n**学生 %s，NN Boss，训练环境路径 %s**\n\n%s" % (t, v, H))
        for b in d["env"]:
            if v in d["env"][b]:
                print(row(b, d["env"][b][v][t]))
