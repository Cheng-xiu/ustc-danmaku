"""v7 长局基线（经济系统 v2 P0）三代理结果的校验与合并。

数据口径：全部是 AI 虚拟玩家对局（danmaku_eval，同一 C 核心），不是真人数据。

只读：读取 raw/ 下三个代理各自由 tools/balance/longrun.py 产出的逐局记录，做一致性校验，
按格（代理 × 档位）、按档（三代理合并）、按代理与全部合并重新汇总，写 summary.json。
不跑对局、不改参数；汇总函数直接复用 longrun.py（与各代理 summary-*.json 同一实现，并逐格对照）。

可选的 raw/_3min/（同一种子 1..1024、max_ticks=10800 的对照运行）存在时，额外做“3 分钟前缀一致性”
校验与 3 分钟 vs 10 分钟对照。

用法（仓库根）：
    .venv/Scripts/python.exe tools/balance/runs/econ-baseline-v7/merge.py
"""
from __future__ import annotations

import json
import math
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(HERE)))))

from tools.balance.common import PATTERNS, file_sha256, read_json, rel, resolve, utf8_stdout, write_json  # noqa: E402
from tools.balance.longrun import (CONTRACT_PATCH_SHA16, DEFAULT_PATCH, EXPECTED_COSTS, GPA_KILLS,  # noqa: E402
                                   TEN_MIN_TICKS, gpa_for_kills, load_v7, summarize, wilson)

TIERS = ("t0", "t1", "t2", "t3")
PROXIES = ("casual", "skilled", "nn_b1_07630")
SEEDS = list(range(1, 1025))
THREE_MIN_TICKS = 10800
RAW = os.path.join(HERE, "raw")
CELL_FILES = {  # 三个代理分别运行，输出目录结构不同（见各自 run.log 的 --out）
    "casual": os.path.join(RAW, "casual", "{t}.json"),
    "skilled": os.path.join(RAW, "skilled", "{t}.json"),
    "nn_b1_07630": os.path.join(RAW, "nn", "raw", "nn_b1_07630", "{t}.json"),
}
PROXY_SUMMARY = {
    "casual": os.path.join(RAW, "casual", "summary-casual.json"),
    "skilled": os.path.join(RAW, "skilled", "summary-skilled.json"),
    "nn_b1_07630": os.path.join(RAW, "nn", "summary-nn.json"),
}
PROXY_LOG = {
    "casual": os.path.join(RAW, "casual", "_work", "run.log"),
    "skilled": os.path.join(RAW, "skilled", "run.log"),
    "nn_b1_07630": os.path.join(RAW, "nn", "run.log"),
}
QUICK_FILES = {  # 16 种子冒烟运行（同 max_ticks 36000）；用于跨运行确定性对照
    "casual": os.path.join(RAW, "casual", "_quick", "raw", "casual", "{t}.json"),
    "nn_b1_07630": os.path.join(RAW, "nn", "quick", "raw", "nn_b1_07630", "{t}.json"),
}
THREE_MIN_FILES = os.path.join(RAW, "_3min", "raw", "{p}", "{t}.json")
THREE_MIN_SUMMARY = os.path.join(RAW, "_3min", "summary.json")


def clean(x):
    """JSON 不允许 NaN：换成 null。"""
    if isinstance(x, float) and (math.isnan(x) or math.isinf(x)):
        return None
    if isinstance(x, dict):
        return {k: clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [clean(v) for v in x]
    return x


def close(a, b, tol=1e-9) -> bool:
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(close(a[k], b[k], tol) for k in a)
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(close(x, y, tol) for x, y in zip(a, b))
    if isinstance(a, float) or isinstance(b, float):
        if a is None or b is None:
            return a is b
        if math.isnan(a) and math.isnan(b):
            return True
        return abs(a - b) <= tol * max(1.0, abs(a), abs(b))
    return a == b


class Checks:
    def __init__(self):
        self.items = []

    def add(self, name: str, ok: bool, detail: str) -> None:
        self.items.append({"check": name, "ok": bool(ok), "detail": detail})
        print("[%s] %s：%s" % ("通过" if ok else "失败", name, detail))


def extended(games: list[dict], max_ticks: int) -> dict:
    """longrun.summarize 之上补：任意时刻（观测窗口内）≥124、截断数、拒绝合计。"""
    s = summarize(games, max_ticks)
    n = len(games)
    k = s["p_gpa37"]["reached"]
    s["p_kills124_any_time_in_window"] = {
        "k": k, "n": n, "p": k / n if n else float("nan"), "wilson95": wilson(k, n),
        "window_sec": max_ticks / 60,
        "def": "观测窗口（max_ticks）内任意时刻累计击倒 ≥124 的局数 / n（含截断局）；击倒单调不减，"
               "数值上等于“死亡前”删失界的下界",
    }
    s["truncated_count"] = s["truncated"]
    s["rejected_total"] = sum(s["patterns"][p]["rejected"][r] for p in PATTERNS for r in s["patterns"][p]["rejected"])
    return s


def compact(s: dict) -> dict:
    """README 表用的扁平摘要。"""
    g = s["p_gpa37"]
    return {
        "games": s["games"],
        "use_share": {p: s["patterns"][p]["use_share"] for p in PATTERNS},
        "energy_share": {p: s["patterns"][p]["energy_share"] for p in PATTERNS},
        "reached_failed_undecided": [g["reached"], g["failed"], g["undecided"]],
        "p_before_death_bounds": [g["bounds"]["lower"], g["bounds"]["upper"]],
        "p_before_death_resolved": g["resolved"],
        "p_before_death_wilson95_envelope": g["bounds"]["wilson95_envelope"],
        "p_before_death_decided_only": [g["decided_only"]["p"]] + list(g["decided_only"]["wilson95"])
        + [g["decided_only"]["n"]],
        "p_any_time_in_window": [s["p_kills124_any_time_in_window"]["p"]] + s["p_kills124_any_time_in_window"]["wilson95"],
        "truncated": s["truncated"],
        "survival_median_sec": s["survival_sec"]["median"],
        "survival_median_censored": s["survival_sec"]["median_censored"],
        "kills_median": s["kills"]["median"],
        "kills_per_min": s["kills_per_min"],
    }


def band_distance(share: float, lo: float = 0.20, hi: float = 0.30) -> float:
    return lo - share if share < lo else (share - hi if share > hi else 0.0)


def main() -> int:
    utf8_stdout()
    ck = Checks()

    # ---------------- 读取
    cells = {p: {} for p in PROXIES}
    for p in PROXIES:
        for t in TIERS:
            f = CELL_FILES[p].format(t=t)
            if os.path.isfile(f):
                cells[p][t] = read_json(f)
    missing = [(p, t) for p in PROXIES for t in TIERS if t not in cells[p]]
    ck.add("四档齐全", not missing, "3 代理 × 4 档 = 12 格逐格存在" if not missing else "缺 %r" % missing)
    if missing:
        return 1

    # ---------------- 格元数据与种子
    meta_bad = [(p, t) for p in PROXIES for t in TIERS
                if cells[p][t]["proxy"] != p or cells[p][t]["tier"] != t or cells[p][t]["max_ticks"] != TEN_MIN_TICKS
                or cells[p][t]["setup"].get("max_ticks") != TEN_MIN_TICKS]
    ck.add("格元数据", not meta_bad, "每格 proxy/tier 字段与文件位置一致，max_ticks=setup.max_ticks=36000"
           if not meta_bad else "不一致：%r" % meta_bad)
    seed_bad = [(p, t) for p in PROXIES for t in TIERS
                if cells[p][t]["seeds"] != SEEDS or [g["seed"] for g in cells[p][t]["games"]] != SEEDS]
    ck.add("同一组种子 1..1024", not seed_bad,
           "12 格的 seeds 字段与逐局 seed 序列都恰为 1..1024（递增、无重复、无缺失）" if not seed_bad else "不符：%r" % seed_bad)
    n_bad = [(p, t, len(cells[p][t]["games"])) for p in PROXIES for t in TIERS if len(cells[p][t]["games"]) != 1024]
    ck.add("每格 n=1024", not n_bad, "12 格各 1024 局，共 12288 局" if not n_bad else "%r" % n_bad)

    # ---------------- 逐局结束状态（失败局）
    anomalies = []
    for p in PROXIES:
        for t in TIERS:
            for g in cells[p][t]["games"]:
                why = []
                if g["boss_dead"] == g["truncated"]:
                    why.append("Boss 死亡与截断不是恰好其一")
                if g["truncated"] and g["ticks"] != TEN_MIN_TICKS:
                    why.append("截断局 ticks≠36000")
                if g["boss_dead"] and not (0 < g["ticks"] <= TEN_MIN_TICKS):
                    why.append("死亡局 ticks 越界")
                if abs(g["gpa"] - gpa_for_kills(g["kills"])) > 1e-9:
                    why.append("gpa 与 floor(430n/(n+20))/100 不符")
                if g["kills"] < 0 or any(v < 0 for v in g["accepted"] + g["energy"]):
                    why.append("负计数")
                if why:
                    anomalies.append({"proxy": p, "tier": t, "seed": g["seed"], "why": why})
    ck.add("失败/异常局", not anomalies,
           "0 局异常：每局恰为 Boss 死亡（ticks≤36000）或截断（ticks=36000）之一，逐局 gpa 与击倒公式一致"
           if not anomalies else "%d 局异常（见 anomalies）" % len(anomalies))

    # ---------------- 参数、日志、可执行文件、模型
    params, pinfo = load_v7(DEFAULT_PATCH)
    sums = {p: read_json(PROXY_SUMMARY[p]) for p in PROXIES}
    logs = {p: open(PROXY_LOG[p], encoding="utf-8").read() for p in PROXIES}
    sha_ok = all(sums[p]["params"]["sha256"] == pinfo["sha256"] and sums[p]["params"]["params_key"] == pinfo["params_key"]
                 and pinfo["sha256"] in logs[p] and pinfo["params_key"] in logs[p] for p in PROXIES)
    ck.add("v7 参数与运行日志一致", sha_ok and pinfo["contract_sha16_match"] and pinfo["web_patch"]["params_equal"]
           and pinfo["version"] == 7 and all(sums[p]["patch_version_sent"] == 7 for p in PROXIES),
           "当前 %s sha256=%s（前 16 位=CONTRACT %s），参数指纹 %s，30 键，费用 35/54/13/82；三份 summary 与三份 run.log "
           "记录同一 sha256 与指纹；内嵌 apps/web/src/content/patch.json params 逐项相同；三次运行都下发 patchVersion=7"
           % (pinfo["file"], pinfo["sha256"], CONTRACT_PATCH_SHA16, pinfo["params_key"]))
    cost_ok = all(sums[p]["params"]["costs"] == EXPECTED_COSTS for p in PROXIES) and "35/54/13/82" in "".join(logs.values())
    ck.add("费用", cost_ok, "三份 summary 的 costs 均为 桃/课/金/淋 = 35/54/13/82")

    cmd_ok = all(sums[p]["seeds"]["first"] == 1 and sums[p]["seeds"]["count"] == 1024 and sums[p]["max_ticks"] == 36000
                 and sums[p]["threads"] == 6 for p in PROXIES)
    ck.add("运行命令", cmd_ok, "; ".join("%s: %s" % (p, sums[p]["command"]) for p in PROXIES))

    exe_now = file_sha256(resolve(sums[PROXIES[0]]["eval_exe"]))
    exe_ok = all(sums[p]["eval_exe_sha256"] == exe_now for p in PROXIES)
    ck.add("danmaku_eval 可执行文件", exe_ok, "三次运行与当前 build/train-env/danmaku_eval.exe 的 sha256 相同：%s" % exe_now)

    ch = {t: {cells[p][t]["config_hash"] for p in PROXIES} for t in TIERS}
    log_ch = {p: dict(re.findall(r"×(t\d)：.*config_hash (\d+)", logs[p])) for p in PROXIES}
    ch_ok = all(len(ch[t]) == 1 for t in TIERS) and all(
        int(log_ch[p].get(t, -1)) == cells[p][t]["config_hash"] for p in PROXIES for t in TIERS)
    ck.add("config_hash", ch_ok, "逐档跨代理相同且与 run.log 一致：%s" % {t: sorted(ch[t]) for t in TIERS})
    smh = {t: {cells[p][t]["student_model_hash"] for p in PROXIES} for t in TIERS}
    ck.add("学生模型", all(len(smh[t]) == 1 for t in TIERS) and all(
        sums[p]["tiers"][t]["student_model_hash"] == next(iter(smh[t])) for p in PROXIES for t in TIERS),
        "逐档跨代理相同的 student_model_hash：%s（longrun 启动时已校验与 tiers.json 的 FNV-1a 一致）"
        % {t: next(iter(smh[t])) for t in TIERS})
    nn_model = sums["nn_b1_07630"]["proxies"]["nn_b1_07630"]
    nn_ok = file_sha256(resolve(nn_model["model"])) == nn_model["model_sha256"]
    ck.add("NN Boss 模型", nn_ok, "%s sha256=%s 与运行时记录相同" % (nn_model["model"], nn_model["model_sha256"]))

    # ---------------- 重算与各代理自身 summary 对照
    recon_bad = []
    for p in PROXIES:
        for t in TIERS:
            mine = summarize(cells[p][t]["games"], TEN_MIN_TICKS)
            theirs = sums[p]["summary"]["cells"][p][t]
            if not close(clean(mine), theirs):
                recon_bad.append((p, t))
    ck.add("重算与各代理 summary 一致", not recon_bad,
           "从 12 格逐局记录重算的汇总与三份 summary-*.json 的 cells 逐字段相同" if not recon_bad else "%r" % recon_bad)

    # ---------------- 跨运行确定性（16 种子冒烟 vs 正式）
    q_res = []
    for p, pat in QUICK_FILES.items():
        for t in TIERS:
            f = pat.format(t=t)
            if not os.path.isfile(f):
                continue
            q = read_json(f)["games"]
            full = cells[p][t]["games"][:len(q)]
            q_res.append(json.dumps(q, sort_keys=True) == json.dumps(full, sort_keys=True))
    if q_res:
        ck.add("跨运行确定性", all(q_res), "casual 与 nn 的 16 种子冒烟运行（独立进程）共 %d 格，逐局记录与正式运行前 16 局逐字节相同"
               % len(q_res))

    # ---------------- 公共随机数说明（不是冲突）
    same_t0_kills = sum(1 for i in range(1024) if len({cells[p]["t0"]["games"][i]["kills"] for p in PROXIES}) == 1)
    ck.add("代理间公共随机数", True,
           "三个代理在同档位用同一种子；danmaku_eval.c run_game 以同一 seed 调 world_reset 与 boss_ai_init，开局世界随机状态相同，"
           "属于公共随机数（配对比较），不是重复或冲突数据（按代码设计说明，未逐 tick 比对）；"
           "Boss 行为不同，轨迹随即分叉（t0 三代理击倒数完全相同的种子 %d/1024）" % same_t0_kills)

    # ---------------- 汇总
    def games_of(ps, ts):
        return [g for p in ps for t in ts for g in cells[p][t]["games"]]

    summary = {
        "cells": {p: {t: extended(cells[p][t]["games"], TEN_MIN_TICKS) for t in TIERS} for p in PROXIES},
        "by_tier": {t: extended(games_of(PROXIES, [t]), TEN_MIN_TICKS) for t in TIERS},
        "by_proxy": {p: extended(games_of([p], TIERS), TEN_MIN_TICKS) for p in PROXIES},
        "all": extended(games_of(PROXIES, TIERS), TEN_MIN_TICKS),
    }

    # ---------------- 3 分钟同种子对照（可选）
    three = None
    if all(os.path.isfile(THREE_MIN_FILES.format(p=p, t=t)) for p in PROXIES for t in TIERS):
        c3 = {p: {t: read_json(THREE_MIN_FILES.format(p=p, t=t)) for t in TIERS} for p in PROXIES}
        s3 = read_json(THREE_MIN_SUMMARY)
        pre_bad, n_dead3, n_alive3 = [], 0, 0
        for p in PROXIES:
            for t in TIERS:
                a, b = cells[p][t]["games"], c3[p][t]["games"]
                if [g["seed"] for g in b] != SEEDS or c3[p][t]["max_ticks"] != THREE_MIN_TICKS:
                    pre_bad.append((p, t, "seeds/max_ticks"))
                    continue
                for ga, gb in zip(a, b):
                    # world.c：tick++ 之后才判截断，且仅在仍 RUNNING 时；第 10800 tick 内死亡的局两次运行都记为死亡
                    if ga["boss_dead"] and ga["ticks"] <= THREE_MIN_TICKS:
                        n_dead3 += 1
                        if json.dumps(ga, sort_keys=True) != json.dumps(gb, sort_keys=True):
                            pre_bad.append((p, t, ga["seed"]))
                    else:
                        n_alive3 += 1
                        if not (gb["truncated"] and gb["ticks"] == THREE_MIN_TICKS and gb["kills"] <= ga["kills"]
                                and all(x <= y for x, y in zip(gb["accepted"], ga["accepted"]))):
                            pre_bad.append((p, t, ga["seed"]))
        param_same = s3["params"]["sha256"] == pinfo["sha256"] and s3["eval_exe_sha256"] == exe_now
        ck.add("3 分钟前缀一致性", not pre_bad and param_same,
               "同参数/同可执行文件/同种子的 10800 tick 运行：10 分钟内 3 分钟前死亡的 %d 局逐局记录完全相同；"
               "3 分钟仍存活的 %d 局在 3 分钟运行中恰被截断于 10800 且击倒与各招次数不超过 10 分钟值"
               % (n_dead3, n_alive3) if not pre_bad else "不符 %d 处：%r" % (len(pre_bad), pre_bad[:10]))
        three = {
            "source": rel(THREE_MIN_SUMMARY), "command": s3["command"], "max_ticks": THREE_MIN_TICKS,
            "cells": {p: {t: compact(extended(c3[p][t]["games"], THREE_MIN_TICKS)) for t in TIERS} for p in PROXIES},
            "by_proxy": {p: compact(extended([g for t in TIERS for g in c3[p][t]["games"]], THREE_MIN_TICKS))
                         for p in PROXIES},
            "by_tier": {t: compact(extended([g for p in PROXIES for g in c3[p][t]["games"]], THREE_MIN_TICKS))
                        for t in TIERS},
        }

    # ---------------- 给母代理的数值摘要
    def share_gap(s):
        return {p: {"use_share": s["patterns"][p]["use_share"],
                    "dist_to_20_30": band_distance(s["patterns"][p]["use_share"]),
                    "energy_share": s["patterns"][p]["energy_share"],
                    "energy_dist_to_20_30": band_distance(s["patterns"][p]["energy_share"])} for p in PATTERNS}

    headline = {
        "share_gap_by_proxy": {p: share_gap(summary["by_proxy"][p]) for p in PROXIES},
        "share_gap_all": share_gap(summary["all"]),
        "p_gpa37_t0_by_proxy": {p: compact(summary["cells"][p]["t0"])["p_before_death_bounds"] for p in PROXIES},
        "p_gpa37_t0_abs_dist_to_0_40": {p: abs(summary["cells"][p]["t0"]["p_gpa37"]["bounds"]["lower"] - 0.40)
                                        for p in PROXIES},
        "note": "t0 = 离线默认推荐档位（apps/web/src/ui/screens/tier-recommend.ts：无已结束局时推荐 t0）；"
                "t0 三格未决局为 0，P(死亡前≥124) 为确定值",
    }

    doc = {
        "data_source": "AI virtual players (danmaku_eval), not human data / AI 虚拟玩家对局，不是真人数据",
        "plan": "docs/final-sprint/economy-v2-plan.md §5 P0",
        "merge_command": ".venv/Scripts/python.exe tools/balance/runs/econ-baseline-v7/merge.py",
        "inputs": {p: {"cells": {t: rel(CELL_FILES[p].format(t=t)) for t in TIERS}, "summary": rel(PROXY_SUMMARY[p]),
                       "run_log": rel(PROXY_LOG[p]), "command": sums[p]["command"],
                       "wall_sec": sums[p]["throughput"]["wall_sec"]} for p in PROXIES},
        "params": pinfo,
        "eval_exe_sha256": exe_now,
        "seeds": {"first": 1, "count": 1024, "shared_by": "全部 12 格（公共随机数）"},
        "max_ticks": TEN_MIN_TICKS, "threshold_kills": GPA_KILLS,
        "matrix": {"proxies": list(PROXIES), "tiers": list(TIERS),
                   "tier_config_hash": {t: next(iter(ch[t])) for t in TIERS},
                   "tier_student_model_hash": {t: next(iter(smh[t])) for t in TIERS},
                   "nn_boss_model": nn_model},
        "definitions": dict(sums[PROXIES[0]]["definitions"], **{
            "p_kills124_any_time_in_window": "10 分钟窗口内任意时刻累计击倒 ≥124 / n（含截断局）及 Wilson95；"
                                             "数值上等于 p_gpa37.bounds.lower",
            "by_tier": "同档三代理合并（3072 局）。三代理共用种子，合并后的 Wilson 区间按独立样本算，偏窄；"
                       "且混合了三种玩家水平，不对应任何单一参考玩家",
        }),
        "checks": ck.items,
        "anomalies": anomalies,
        "summary": clean(summary),
        "compact": clean({"cells": {p: {t: compact(summary["cells"][p][t]) for t in TIERS} for p in PROXIES},
                          "by_tier": {t: compact(summary["by_tier"][t]) for t in TIERS},
                          "by_proxy": {p: compact(summary["by_proxy"][p]) for p in PROXIES},
                          "all": compact(summary["all"])}),
        "three_min_same_seeds": clean(three),
        "headline": clean(headline),
    }
    out = os.path.join(HERE, "summary.json")
    write_json(out, doc)
    ok = all(c["ok"] for c in ck.items)
    print("已写 %s（校验%s）" % (rel(out), "全部通过" if ok else "有失败项"))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
