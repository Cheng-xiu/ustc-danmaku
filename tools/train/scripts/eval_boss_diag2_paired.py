"""DIAG-EVAL 配对分析：读 eval_diag.json（eval_boss_diag2.py 输出），逐种子配对差 + 自助法 95% 区间。AI 虚拟玩家数据。
指标：每局每分钟击倒（kills/ticks*3600）；Boss 死亡以 ticks < max_ticks 判定（对局只因 Boss 死亡或截断结束）。
用法：python tools/train/scripts/eval_boss_diag2_paired.py tools/train/runs/boss-v7-diag/eval_diag.json
"""
import json, sys
import numpy as np

d = json.load(open(sys.argv[1], encoding="utf-8"))
MT = d["max_ticks"]
rng = np.random.RandomState(20261209)
cells = d["cells"]
NN = ["fresh", "explore", "b2"]


def get(boss, var, tier):
    c = cells[boss][var][tier]
    return np.array(c["per_game_kpm"]), (np.array(c["per_game_ticks"]) < MT).astype(float)


def boot(x, n=10000):
    m = rng.randint(0, len(x), (n, len(x)))
    b = x[m].mean(1)
    return float(x.mean()), float(np.percentile(b, 2.5)), float(np.percentile(b, 97.5))


def row(a, b):
    k = boot(a[0] - b[0]); dd = boot(a[1] - b[1])
    return k, dd


out = {}
print("| 口径 | 学生 | 对比 | 击倒/分差均值 [95% CI] | Boss 死亡率差 [95% CI] |")
print("|---|---|---|---|---|")
for var in ("deploy", "rand0.25", "sample"):
    for t in (("t0", "t2", "t4") if var == "deploy" else ("t2", "t4")):
        pairs = []
        for nn in NN:
            for ref in ("script", "skilled"):
                pairs.append((nn, ref))
        for nn, ref in [("fresh", "b2"), ("explore", "b2")]:
            pairs.append((nn, ref))
        # 三个 NN 平均 vs 脚本
        for ref in ("script", "skilled"):
            nnk = np.mean([get(n, var, t)[0] for n in NN], 0); nnd = np.mean([get(n, var, t)[1] for n in NN], 0)
            r = get(ref, var, t)
            k, dd = row((nnk, nnd), r)
            out["%s/%s/NNmean-vs-%s" % (var, t, ref)] = {"kpm": k, "dead": dd}
            print("| %s | %s | 三NN均值 - %s | %+.2f [%+.2f, %+.2f] | %+.3f [%+.3f, %+.3f] |" % ((var, t, ref) + k + dd))
        for nn, ref in pairs:
            k, dd = row(get(nn, var, t), get(ref, var, t))
            out["%s/%s/%s-vs-%s" % (var, t, nn, ref)] = {"kpm": k, "dead": dd}
            print("| %s | %s | %s - %s | %+.2f [%+.2f, %+.2f] | %+.3f [%+.3f, %+.3f] |" % ((var, t, nn, ref) + k + dd))
json.dump(out, open(sys.argv[1].replace(".json", "_paired.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
# 校验：死亡代理与 summarize 的 boss_dead 一致
bad = 0
for b, c in cells.items():
    for v, ts in c.items():
        for t, s in ts.items():
            if int((np.array(s["per_game_ticks"]) < MT).sum()) != s["boss_dead"]:
                bad += 1
print("死亡代理不一致格数：", bad)
