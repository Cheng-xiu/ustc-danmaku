"""核对 report-draft.md 抽查的数字与证据文件是否一致。

每条断言 = (标签, 证据文件, 从证据算出的值, 报告里写的值)。证据优先取 docs/final-sprint/evidence/ 下的入库路径；
已归档的（adapt-main）优先取 evidence/ 路径；只存在于 runs/ 的（诊断日志全量 log.csv）取 runs/ 路径并标“待归档”。
另外把“报告里写的值”（字符串）在 report-draft.md 全文里搜一遍，没找到只提示（不算证据不一致）。

用法：.venv/Scripts/python.exe tools/report/check_report_numbers.py [--draft PATH] [--json OUT]
退出码：证据与断言不一致的条数（0 = 全部一致）。
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

from report_common import REPO, REPORT_DIR, sha256_file

EV = REPO / "docs" / "final-sprint" / "evidence"
RUNS_BAL = REPO / "tools" / "balance" / "runs"


def J(p: Path):
    return json.loads(p.read_text(encoding="utf-8"))


def metric(evid: dict, name: str) -> dict:
    return {m["metric"]: m for m in evid["metrics"]}[name]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--draft", type=Path, default=REPORT_DIR / "report-draft.md")
    ap.add_argument("--json", type=Path, default=None)
    args = ap.parse_args()
    draft = args.draft.read_text(encoding="utf-8") if args.draft.exists() else ""

    claims: list[dict] = []

    def add(label, path: Path, actual, claimed, fmt="{}", draft_str=None, pending=False):
        a = fmt.format(actual) if not isinstance(actual, str) else actual
        c = claimed if isinstance(claimed, str) else fmt.format(claimed)
        claims.append({"label": label, "evidence": str(path.relative_to(REPO)).replace("\\", "/"), "actual": a,
                       "claimed": c, "ok": a == c, "pending_archive": pending,
                       "in_draft": (draft_str or c) in draft if draft else None})

    # 1 学生阶段一
    rows = {r["update"]: r for r in csv.DictReader(open(EV / "train/student-s1/log.csv", encoding="utf-8"))
            if r.get("eval_kills")}
    p = EV / "train/student-s1/log.csv"
    add("学生 s1 第 0 次 eval_kills", p, float(rows["0"]["eval_kills"]), "60.81", "{:.2f}")
    add("学生 s1 第 1960 次 eval_kills", p, float(rows["1960"]["eval_kills"]), "1.47", "{:.2f}")
    add("学生 s1 第 0 次 eval_return", p, float(rows["0"]["eval_return"]), "-33.73", "{:.2f}")
    add("学生 s1 第 1960 次 eval_return", p, float(rows["1960"]["eval_return"]), "10.30", "{:.2f}")

    # 2 Boss 阶段一
    p = EV / "train/boss-b1/summary.json"
    s = J(p)
    add("boss-b1 更新次数", p, s.get("num_updates"), "7630")
    add("boss-b1 环境步", p, s.get("env_steps"), "1000079360")

    # 3 Boss 终评（部署路径）
    p = EV / "train/boss-final/eval_boss_final.json"
    bf = J(p)["deploy"]["b1_07630"]["tiers"]
    for t, kpm, dead, sh, dist in [("t0", "24.30", 15, 83, 56), ("t1", "12.89", 3, None, 46), ("t2", "10.89", 12, 7, 45),
                                   ("t3", "7.89", 19, None, 32), ("t4", "5.89", 36, 28, 24)]:
        c = bf[t]
        add(f"终评 {t} 每分钟击倒", p, round(c["kills_per_min"], 2), kpm, "{:.2f}")
        add(f"终评 {t} Boss 死亡局数/64", p, c["boss_dead"], dead)
        if sh is not None:
            add(f"终评 {t} 淋浴能量占比%", p, round(c["energy_share"]["shower"] * 100), sh)
        add(f"终评 {t} 有效不同局", p, c["distinct_games"], dist)
    add("终评 t1 课表能量占比%", p, round(bf["t1"]["energy_share"]["course"] * 100), 84)
    add("终评 t2 课表能量占比%", p, round(bf["t2"]["energy_share"]["course"] * 100), 93)
    add("终评 t3 课表能量占比%", p, round(bf["t3"]["energy_share"]["course"] * 100), 92)
    zero = all(c["accepted"]["ring"] == 0 and c["accepted"]["mine"] == 0
               for b, v in J(p)["deploy"].items() if b.startswith("b1_") for c in v["tiers"].values())
    add("7 个 b1 检查点 × t0–t4（部署）桃李苑与金矿接受次数全为 0", p, str(zero), "True")

    # 4 v7 evidence
    p = EV / "balance/v7/evidence_v7.json"
    ev = J(p)
    add("v7 目标函数 改前", p, round(ev["objective_before"]["total"], 4), "0.6199", "{}")
    add("v7 目标函数 改后", p, round(ev["objective_after"]["total"], 4), "0.3568", "{}")
    m = metric(ev, "objective.total")
    add("v7 目标函数 差值", p, round(m["delta"], 4), "-0.2631", "{}")
    add("v7 目标函数 差值区间", p, f"[{m['delta_ci95'][0]:.4f}, {m['delta_ci95'][1]:.4f}]", "[-0.2752, -0.2499]",
        draft_str="[−0.2752, −0.2499]")
    for pat, zh, b, a in [("ring", "桃李苑", 6.7, 27.0), ("course", "课表", 31.0, 27.0), ("mine", "金矿", 44.2, 25.5),
                          ("shower", "淋浴", 18.0, 20.5)]:
        mm = metric(ev, f"overall.{pat}.energy_share")
        add(f"v7 {zh} 能量占比 改前%", p, round(mm["before"] * 100, 1), b, "{:.1f}")
        add(f"v7 {zh} 能量占比 改后%", p, round(mm["after"] * 100, 1), a, "{:.1f}")
    for pat, zh, b, a in [("course", "课表", 2.04, 1.31), ("mine", "金矿", 0.84, 1.56)]:
        mm = metric(ev, f"overall.{pat}.kills_per_100_energy")
        add(f"v7 {zh} 每百能量击倒 改前", p, round(mm["before"], 2), b, "{:.2f}")
        add(f"v7 {zh} 每百能量击倒 改后", p, round(mm["after"], 2), a, "{:.2f}")
    sm = metric(ev, "objective.share")
    add("v7 失衡指数 改前", p, round(sm["before"], 3), "0.342", "{}")
    add("v7 失衡指数 改后", p, round(sm["after"], 3), "0.136", "{}")

    # 5 holdout Boss 死亡率
    p = EV / "balance/v7/holdout.json"
    cands = {c["label"]: c for c in J(p)["candidates"]}
    pct = lambda x: round(x * 100, 1)  # noqa: E731
    add("基线 t2 Boss 死亡率%", p, pct(cands["baseline"]["metrics"]["tiers"]["t2"]["boss_dead_rate"]), 13.1, "{:.1f}")
    add("基线 t4 Boss 死亡率%", p, pct(cands["baseline"]["metrics"]["tiers"]["t4"]["boss_dead_rate"]), 54.9, "{:.1f}")
    add("v7 t2 Boss 死亡率%", p, pct(cands["rank3"]["metrics"]["tiers"]["t2"]["boss_dead_rate"]), 5.0, "{:.1f}")
    add("v7 t4 Boss 死亡率%", p, pct(cands["rank3"]["metrics"]["tiers"]["t4"]["boss_dead_rate"]), 16.4, "{:.1f}")
    add("基线 混合池 Boss 死亡率%", p, pct(cands["baseline"]["metrics"]["overall"]["boss_dead_rate"]), 29.8, "{:.1f}")
    add("v7 混合池 Boss 死亡率%", p, pct(cands["rank3"]["metrics"]["overall"]["boss_dead_rate"]), 13.9, "{:.1f}")

    # 6 有效不同局
    p = EV / "balance/bal7/ess_v7.json"
    if p.exists():
        e = J(p)["ess"]
        add("v7 nn_boss/t2 有效不同局", p, e["nn_boss/t2"]["distinct"], 36)
        add("v7 nn_boss/t4 有效不同局", p, e["nn_boss/t4"]["distinct"], 16)

    # 7 补丁
    p = EV / "balance/v7/patch_v7.json"
    pj = J(p)
    add("v7 补丁参数个数", p, len(pj["params"]), 30)
    add("v7 补丁文件 sha256 前 8 位", p, sha256_file(p)[:8], "964672d6")

    # 8 b2
    p = EV / "train/boss-b2/summary.json"
    if p.exists():
        b2 = J(p)
        add("b2 评估前 击倒/局", p, round(b2["eval_before"]["kills"], 1), 35.9, "{:.1f}")
        add("b2 评估后 击倒/局", p, round(b2["eval_after"]["kills"], 1), 38.8, "{:.1f}")
        add("b2 评估前 Boss 死亡率", p, round(b2["eval_before"]["boss_dead"], 3), 0.125, "{}")
        add("b2 评估后 Boss 死亡率", p, round(b2["eval_after"]["boss_dead"], 3), 0.016, "{}")
        add("b2 评估前 淋浴/局", p, round(b2["eval_before"]["use_shower"], 2), 11.55, "{:.2f}")
        add("b2 评估后 淋浴/局", p, round(b2["eval_after"]["use_shower"], 2), 12.30, "{:.2f}")
        add("b2 评估前 课表/局", p, round(b2["eval_before"]["use_course"], 2), 5.70, "{:.2f}")
        add("b2 评估后 课表/局", p, round(b2["eval_after"]["use_course"], 2), 4.83, "{:.2f}")
        add("b2 更新次数", p, b2["num_updates"], 2289)
    p = EV / "train/boss-b2/eval_watch.csv"
    if p.exists():
        last = list(csv.DictReader(open(p, encoding="utf-8")))[-1]
        add("b2 末次旁路 t2 课表能量占比", p, round(float(last["t2_energy_course"]), 2), 0.85, "{:.2f}")
        add("b2 末次旁路 t4 课表能量占比", p, round(float(last["t4_energy_course"]), 2), 0.72, "{:.2f}")

    # 9 fresh 放弃更新号（来自本次出图的 manifest，源日志在 runs/，evidence 里是抽样）
    mp = REPORT_DIR / "train-figures-manifest.json"
    if mp.exists():
        mk = J(mp)["scripts"]["training_curves"]["boss_v7_fresh_abandon_updates"]
        add("fresh 桃李苑 持续 <0.2 起始更新", mp, mk["ring"]["sustained_below_0.2"], 41)
        add("fresh 金矿 持续 <0.2 起始更新", mp, mk["mine"]["sustained_below_0.2"], 42)
        add("fresh 桃李苑 10 次均值 <0.1 更新", mp, mk["ring"]["trailing10_mean_below_0.1"], 50)
        add("fresh 金矿 10 次均值 <0.1 更新", mp, mk["mine"]["trailing10_mean_below_0.1"], 51)

    # 10 诊断配对
    p = EV / "train/boss-v7-diag/paired.md"
    if p.exists():
        txt = p.read_text(encoding="utf-8")
        add("diag deploy t0 三NN均值−script", p, str("-7.65 [-8.29, -7.02]" in txt), "True",
            draft_str="−7.65 [−8.29, −7.02]")
        add("diag rand0.25 t2 三NN均值−script", p, str("+7.08 [+6.68, +7.49]" in txt), "True",
            draft_str="+7.08 [+6.68, +7.49]")

    # 11 第三环
    p = EV / "insight/dryrun/cluster.json"
    cl = J(p)["bot"]
    add("聚类 k", p, cl["k"], 5)
    for k, v in (("3", "0.268"), ("4", "0.310"), ("5", "0.323")):
        add(f"轮廓系数 k={k}", p, f"{cl['silhouette'][k]:.3f}", v)
    add("匈牙利准确率", p, f"{cl['validation']['matchedAccuracy']:.3f}", "0.599")
    add("匈牙利准确率上限", p, f"{cl['validation']['matchedAccuracyCeiling']:.3f}", "0.625")
    p = EV / "insight/dryrun/bandit.json"
    pol = J(p)["policies"]
    add("遗憾 随机推荐", p, f"{pol['random']['finalMean']:.1f}", "1135.3")
    add("遗憾 汤普森 ALS 先验", p, f"{pol['thompson_als_prior']['finalMean']:.1f}", "354.3")
    add("遗憾 汤普森 平坦先验", p, f"{pol['thompson_flat']['finalMean']:.1f}", "396.1")

    # 12 档位
    p = REPO / "apps/web/src/content/tiers.json"
    tj = {t["id"]: t for t in J(p)}
    for t, h in (("t1", 3885994504), ("t2", 3794427945), ("t3", 3473735154), ("t4", 3030007434)):
        add(f"{t} 模型哈希", p, tj[t]["studentModelHash"], h)
    add("t4 累计更新次数", p, tj["t4"]["trainUpdates"], 4249)
    p = REPO / "apps/web/src/content/models/boss-b1_07630.udnn"
    add("Boss 模型 sha256 前 8 位", p, sha256_file(p)[:8], "4e3179c7")
    add("Boss 模型字节数", p, p.stat().st_size, 200892)

    # 13 自适应迭代（已归档到 evidence/balance/adapt-main；未归档时退回运行目录并标“待归档”）
    p = EV / "balance/adapt-main/round-01/converge.json"
    pend = not p.exists()
    if pend:
        p = RUNS_BAL / "adapt-main/round-01/converge.json"
    if p.exists():
        c = J(p)
        add("adapt-main 第 1 轮 NN 失衡指数", p, f"{c['imbalance_nn']:.4f}", "0.7153", pending=pend)
        add("adapt-main 第 1 轮 混合池失衡指数", p, f"{c['imbalance_pool']:.4f}", "0.1518", pending=pend)
    p = EV / "balance/adapt-main/round-01/eval.json"
    pend = not p.exists()
    if pend:
        p = RUNS_BAL / "adapt-main/round-01/eval.json"
    if p.exists():
        pat = J(p)["nn"]["overall"]["patterns"]
        add("b2 NN（v7）课表 每百能量击倒", p, f"{pat['course']['kills_per_100_energy']:.2f}", "1.06", pending=pend)
        add("b2 NN（v7）淋浴 每百能量击倒", p, f"{pat['shower']['kills_per_100_energy']:.2f}", "1.60", pending=pend)

    # 15 僵局诊断与修复（已归档：docs/final-sprint/evidence/train/stalemate-*）
    p = EV / "train/stalemate-matrix/matrix.json"
    if p.exists():
        cell = next(c for c in J(p)["cells"]
                    if (c["boss"], c["patch"], c["tier"], c["mode"]) == ("r02", "v8", "t4", "deploy"))
        add("r02@v8@t4 部署 不同结果局数", p, cell["distinct_games"], 1)
        add("r02@v8@t4 部署 击倒/分", p, f"{cell['kills_per_min']:.2f}", "0.67")
    p = EV / "train/stalemate-matrix/verify-export.json"
    if p.exists():
        cell = next(c for c in J(p)["cells"]
                    if (c["boss"], c["patch"], c["tier"], c["mode"]) == ("r02", "v8", "t4", "deploy"))
        add("r02@v8@t4 部署 上场人数", p, sorted(set(cell["per_game"]["deployed"])) == [3], "True")
        add("r02@v8@t4 部署/deploy 对 rand0.25 击倒比", p, f"{cell['path_ratio']:.3f}", "0.105")
        add("r02@v8@t4 部署 满能量闲置", p, f"{100 * cell['energy_full_idle_ratio']:.1f}%", "0.5%")
    p = EV / "train/stalemate-matrix/diag/out-slice-r02-v8-mt10800.json"
    if p.exists():
        o = J(p)["overall"]["patterns"]["course"]
        add("僵局 课表每局弹丸（2 局合计/2）", p, o["bullets"] // 2, 1218)
        add("僵局 课表命中率", p, f"{100 * o['hits'] / o['bullets']:.2f}%", "0.33%")
    p = EV / "train/stalemate-matrix/diag/out-b2-v7.json"
    if p.exists():
        o = J(p)["overall"]["patterns"]["course"]
        add("b2@v7 课表命中率", p, f"{100 * o['hits'] / o['bullets']:.2f}%", "2.93%")
    p = EV / "train/stalemate-fix/summary.json"
    if p.exists():
        s = J(p)
        n = s["neighborhood_3min"]["141"]
        add("lane141 3 分钟 不同结果", p, n["distinct_games"], 18)
        add("lane141 3 分钟 击倒/分", p, f"{n['kills_per_min']:.2f}", "4.54")
        add("lane141 3 分钟 上场人数", p, "%d–%d" % (n["deployed_min"], n["deployed_max"]), "12–25")
        t = s["thirty_minute"]["r02_lane141"]
        add("lane141 30 分钟 不同结果", p, t["distinct_games"], 57)
        add("lane141 30 分钟 击倒/分", p, f"{t['kills_per_min']:.2f}", "5.10")
        add("lane141 30 分钟 Boss 死亡局", p, t["boss_dead_rate"], 1.0)
        c = s["thirty_minute"]["r02_v8_lane129_control"]
        add("v8 对照 30 分钟跑满局", p, c["truncated_ticks"], 22)
        add("v8 对照 30 分钟严格首波锁", p, c["hard_lock_strict"], 0)

    # 14 文本类证据（部署日志、档位表）：数字在文件中出现
    p = REPO / "docs/final-sprint/deploy-log.md"
    dl = p.read_text(encoding="utf-8")
    for s_, label in [("MemoryPeak` 70.3 MiB", "VPS MemoryPeak 70.3 MiB"), ("单次采样窗口最高 41%", "VPS CPU 窗口最高 41%"),
                      ("复算通过 80", "灌数复算 80"), ("t1 18/18 击倒", "t1 复算 18/18"), ("t2 17/17", "t2 复算 17/17"),
                      ("t3 17/17", "t3 复算 17/17"), ("t4 14/14", "t4 复算 14/14")]:
        add(f"deploy-log：{label}", p, str(s_ in dl), "True", draft_str=None)
    p = EV / "train/tiers/tables.md"
    tt = p.read_text(encoding="utf-8")
    add("tiers 表：t0 casual 击倒 20.86", p, str("20.86" in tt), "True")
    add("tiers 表：t1 部署 6.04", p, str("6.04" in tt), "True")
    add("tiers 表：t4 部署 0.45", p, str("0.45" in tt), "True")

    bad = [c for c in claims if not c["ok"]]
    for c in claims:
        flag = "OK " if c["ok"] else "BAD"
        extra = "" if c["in_draft"] in (None, True) else "（草稿里没找到这个写法）"
        pend = "【待归档】" if c["pending_archive"] else ""
        print(f"[{flag}] {c['label']}: 证据 {c['actual']} / 报告 {c['claimed']}  〔{c['evidence']}〕{pend}{extra}")
    print(f"共 {len(claims)} 条，证据与断言不一致 {len(bad)} 条；草稿里未找到写法 "
          f"{sum(1 for c in claims if c['in_draft'] is False)} 条（仅提示）")
    if args.json:
        args.json.write_text(json.dumps(claims, ensure_ascii=False, indent=1), encoding="utf-8")
    sys.exit(len(bad))


if __name__ == "__main__":
    main()
