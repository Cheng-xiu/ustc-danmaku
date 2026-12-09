"""DIAG：从 log.csv 取内置评估（对核心脚本学生，argmax）的四招接受次数曲线。用法：diag_curve.py 运行目录 [每隔多少次更新]"""
import csv, sys
rows = list(csv.DictReader(open(sys.argv[1] + "/log.csv", encoding="utf-8")))
step = int(sys.argv[2]) if len(sys.argv) > 2 else 100
print("| 更新 | 评估 桃/课/金/淋 | 评估击倒 | 评估死亡率 | 训练(采样) 桃/课/金/淋 每局 | 熵系数 |")
print("|---|---|---|---|---|---|")
last = -10**9
for r in rows:
    if not r.get("eval_use_ring"):
        continue
    u = int(float(r["update"]))
    if u - last < step and u != int(float(rows[-1]["update"])):
        continue
    last = u
    f = lambda k: float(r[k]) if r.get(k) not in (None, "") else float("nan")
    print("| %d | %.1f/%.1f/%.1f/%.1f | %.1f | %.3f | %.1f/%.1f/%.1f/%.1f | %.4f |" % (
        u, f("eval_use_ring"), f("eval_use_course"), f("eval_use_mine"), f("eval_use_shower"), f("eval_kills"),
        f("eval_boss_dead"), f("train_use_ring"), f("train_use_course"), f("train_use_mine"), f("train_use_shower"), f("ent_coef")))
