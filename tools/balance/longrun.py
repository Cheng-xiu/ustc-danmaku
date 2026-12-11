"""经济系统 v2 P0：只读长局评估器（docs/final-sprint/economy-v2-plan.md §1、§3、§5 P0）。

数据口径：全部是 AI 虚拟玩家对局（脚本/NN Boss 代理 × 脚本/NN 学生档位），不是真人数据。

做什么：
- 矩阵 = 学生档位 t0..t3 × Boss 代理 {casual 脚本, skilled 脚本, NN Boss boss-b1_07630}；
  每个格子（代理 × 档位）一次 danmaku_eval 调用，所有格子共用同一组种子 first..first+N-1（默认 1..N，逐一递增）。
- 参数：默认加载线上 v7 补丁（docs/final-sprint/evidence/balance/v7/patch_v7.json，与内嵌
  apps/web/src/content/patch.json 的 params 逐项相同），启动时校验四招费用 35/54/13/82，打印文件 sha256 与参数指纹。
- 每局跑到 Boss 死亡或 max_ticks（默认 36000 tick = 10 分钟）截断；逐局记录 seed/tier/proxy/存活 tick/累计击倒/
  死亡或截断/四招 accepted 次数、能量消耗与按原因分类的拒绝数（来自 danmaku_eval 逐局字段）。
- 汇总：四招 use_share（次数占比，主）与 energy_share（能量占比，辅）；P(死亡前累计击倒≥124) 按“已定达成/已定失败/未决”
  三计数报告 [下界, 上界] 与 Wilson 95% 外包区间，另给仅已定局的估计（截断且 <124 的局是删失，不算失败）；
  中位存活秒；每分钟击倒（按对局内 tick 折算的秒数，不按墙钟）。

不做什么：不改核心、不改参数表与规则；对局逻辑全部在 danmaku_eval（同一 C 核心）里，本脚本只组织输入与汇总。

用法：
    .venv/Scripts/python.exe tools/balance/longrun.py --seeds 1024 --threads 4
    .venv/Scripts/python.exe tools/balance/longrun.py --quick            # 16 种子 × 全部档位与代理
    .venv/Scripts/python.exe tools/balance/longrun.py --selftest         # 1 线程 vs 4 线程逐位一致
    .venv/Scripts/python.exe tools/balance/longrun.py --selftest --seeds 64 --threads 8   # 64 种子，1 vs 8 线程
    # 评估任意 Boss 模型（UDNN1，kind=model，与 nn_b1_07630 同一装载路径）；可重复，名字进矩阵与输出目录
    .venv/Scripts/python.exe tools/balance/longrun.py --boss-model p3c=tools/train/runs/x/models/boss_last.udnn \\
        --proxies nn_b1_07630 p3c --params P --no-cost-check
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
from typing import Sequence

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance.common import (PATTERNS, PATTERN_ZH, ROOT, canonical_params_key, file_sha256, read_json,  # noqa: E402
                                  rel, resolve, utf8_stdout, write_json)
from tools.balance.evaluate import (DEFAULT_EVAL_EXE, BossSpec, EvalSettings, TierSpec, build_eval_input,  # noqa: E402
                                    call_danmaku_eval, load_params)

TICKS_PER_SEC = 60
TEN_MIN_TICKS = 36000
GPA_KILLS = 124  # GPA = floor(430n/(n+20))/100：n=124 → 3.70，n=123 → 3.69
REJECT_REASONS = ("no_energy", "busy", "geometry", "no_target")
# 经济系统 v2 逐局只读诊断（danmaku_eval 2026-12-10 追加；旧可执行文件没有这些字段时不写入记录）
ECON_GAME_FIELDS = ("uses", "saturated", "first_saturated_tick", "final_cost_now", "final_cost_base")
Z95 = 1.959963984540054

DEFAULT_PATCH = "docs/final-sprint/evidence/balance/v7/patch_v7.json"
WEB_PATCH = "apps/web/src/content/patch.json"
CONTRACT_PATCH_SHA16 = "964672d63bb73a07"  # CONTRACT.md 记录的 v7 补丁文件 sha256 前 16 位
EXPECTED_COSTS = {"ring": 35, "course": 54, "mine": 13, "shower": 82}
TIERS_JSON = "apps/web/src/content/tiers.json"
MODELS_DIR = "apps/web/src/content/models"
TIER_MODEL_FILES = {"t1": "t1-s1_00080.udnn", "t2": "t2-s1_00960.udnn", "t3": "t3-s2_00400.udnn",
                    "t4": "t4-s2_02289.udnn"}
ALL_TIERS = ("t0", "t1", "t2", "t3")
NN_BOSS_MODEL = "apps/web/src/content/models/boss-b1_07630.udnn"  # 与 tools/train/runs/boss-b1/models/boss_07630.udnn 字节相同
PROXIES = {
    "casual": BossSpec(name="casual", kind="script", preset="casual"),
    "skilled": BossSpec(name="skilled", kind="script", preset="skilled"),
    "nn_b1_07630": BossSpec(name="nn_b1_07630", kind="model", model=NN_BOSS_MODEL),
}
ALL_PROXIES = tuple(PROXIES)
UDNN_MAGIC = b"UDNN"
_PROXY_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
DEFAULT_OUT = "tools/balance/runs/econ-baseline-v7"


# ---------------------------------------------------------------- 小工具

def fnv1a32(data: bytes) -> int:
    """与 danmaku_eval / tiers.json studentModelHash 相同的 FNV-1a 32 位哈希。"""
    h = 2166136261
    for b in data:
        h ^= b
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def wilson(k: int, n: int, z: float = Z95) -> list[float]:
    """Wilson 得分区间：center = (p + z²/2n)/(1 + z²/n)，half = z·sqrt(p(1−p)/n + z²/4n²)/(1 + z²/n)，p = k/n。"""
    if n <= 0:
        return [float("nan"), float("nan")]
    p = k / n
    den = 1.0 + z * z / n
    center = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return [max(0.0, center - half), min(1.0, center + half)]


def median(values: Sequence[float]) -> float:
    v = sorted(values)
    n = len(v)
    if n == 0:
        return float("nan")
    return float(v[n // 2]) if n % 2 else 0.5 * (v[n // 2 - 1] + v[n // 2])


def gpa_for_kills(n: int) -> float:
    return math.floor(430 * n / (n + 20)) / 100.0


# ---------------------------------------------------------------- Boss 代理表

def parse_boss_model(arg: str) -> BossSpec:
    """--boss-model NAME=PATH → BossSpec(kind=model)。

    名字只许字母数字与 _.-（会用作 raw/<名字>/ 目录名），不得与内置三代理重名；文件须存在且以 UDNN 魔数开头。
    装载与 nn_b1_07630 完全同一路径（BossSpec.to_eval → danmaku_eval boss.kind=model），所以对同一 .udnn
    结果逐位相同（tests/test_longrun.py 的 CustomBossModel）。"""
    if "=" not in arg:
        raise SystemExit("--boss-model 需要 NAME=PATH，收到 %r" % arg)
    name, path = arg.split("=", 1)
    name, path = name.strip(), path.strip()
    if not _PROXY_NAME_RE.match(name):
        raise SystemExit("--boss-model 名字 %r 不合法（只许字母数字与 _.-，首字符为字母数字，≤64 字符）" % name)
    if name in PROXIES:
        raise SystemExit("--boss-model 名字 %r 与内置代理重名（内置：%s）" % (name, ", ".join(PROXIES)))
    full = resolve(path)
    if not os.path.isfile(full):
        raise SystemExit("--boss-model %s：找不到文件 %s" % (name, path))
    with open(full, "rb") as f:
        head = f.read(len(UDNN_MAGIC))
    if head != UDNN_MAGIC:
        raise SystemExit("--boss-model %s：%s 不是 UDNN1 模型（文件头 %r）" % (name, path, head))
    return BossSpec(name=name, kind="model", model=path)


def proxy_table(extra: Sequence[BossSpec] = ()) -> dict:
    """内置三代理（不变）+ --boss-model 追加的模型代理；名字重复则退出。"""
    table = dict(PROXIES)
    for sp in extra:
        if sp.name in table:
            raise SystemExit("Boss 代理名重复：%s" % sp.name)
        table[sp.name] = sp
    return table


def model_identity(path: str) -> dict:
    """模型文件的 sha256 与 FNV-1a 32（后者与 danmaku_eval setup.boss_model_hash 同算法）。"""
    full = resolve(path)
    with open(full, "rb") as f:
        data = f.read()
    return {"model": rel(full), "model_sha256": file_sha256(full), "model_fnv1a32": fnv1a32(data)}


# ---------------------------------------------------------------- 参数与档位

def load_v7(path: str = DEFAULT_PATCH, check_costs: bool = True) -> tuple[dict, dict]:
    """加载补丁参数（复用 evaluate.load_params）并校验；返回 (params, 来源信息)。"""
    p = resolve(path)
    raw = read_json(p)
    params = load_params(path)
    sha = file_sha256(p)
    info = {"file": rel(p), "sha256": sha, "version": int(raw.get("version", 6)) if isinstance(raw, dict) else None,
            "name": raw.get("name") if isinstance(raw, dict) else None, "n_params": len(params),
            "params_key": canonical_params_key(params),
            "contract_sha16_match": sha.startswith(CONTRACT_PATCH_SHA16)}
    wp = resolve(WEB_PATCH)
    if os.path.isfile(wp):
        web = read_json(wp)
        info["web_patch"] = {"file": rel(wp), "version": web.get("version"),
                             "params_equal": {k: v for k, v in web.get("params", [])} == params}
    costs = {pat: params.get(pat + ".cost") for pat in PATTERNS}
    info["costs"] = costs
    if check_costs:
        bad = {k: (costs[k], v) for k, v in EXPECTED_COSTS.items() if costs[k] is None or float(costs[k]) != v}
        if bad:
            raise SystemExit("参数费用校验失败（期望 35/54/13/82）：%r" % bad)
    return params, info


def tier_specs(names: Sequence[str]) -> list[TierSpec]:
    """档位 = 网页 tiers.json（t0 脚本学生；t1..t4 内嵌模型、mix 1000）。校验模型文件 FNV-1a 与 tiers.json 一致。"""
    table = {t["id"]: t for t in read_json(resolve(TIERS_JSON))}
    out = []
    for n in names:
        if n not in table:
            raise SystemExit("未知档位 %s（tiers.json 有：%s）" % (n, ", ".join(table)))
        row = table[n]
        if row.get("studentModelHash") is None:
            out.append(TierSpec(name=n, model=None))
            continue
        mp = os.path.join(MODELS_DIR, TIER_MODEL_FILES[n])
        with open(resolve(mp), "rb") as f:
            h = fnv1a32(f.read())
        if h != int(row["studentModelHash"]):
            raise SystemExit("档位 %s 模型哈希 %d 与 tiers.json 的 %d 不一致" % (n, h, row["studentModelHash"]))
        out.append(TierSpec(name=n, model=mp, mix=int(row.get("mixPermille", 1000))))
    return out


# ---------------------------------------------------------------- 运行一个格子

def game_record(g: dict, proxy: str, tier: str) -> dict:
    """danmaku_eval 逐局 JSON → 本评估器的逐局记录。"""
    if "energy" not in g or "rejected" not in g:
        raise SystemExit("danmaku_eval 输出缺逐局 energy/rejected 字段：请按 tools/train/env/README.md 用 "
                         "bash tools/train/env/build.sh 重建 build/train-env/danmaku_eval.exe")
    rec = {
        "seed": int(g["seed"]), "tier": tier, "proxy": proxy, "ticks": int(g["ticks"]), "kills": int(g["kills"]),
        "boss_dead": bool(g["boss_dead"]), "truncated": bool(g["truncated"]), "gpa": float(g["gpa"]),
        "boss_hits_taken": int(g["boss_hits_taken"]), "perk_picks": int(g["perk_picks"]),
        "deployed": int(g["deployed"]),
        "accepted": [int(v) for v in g["accepted"]], "energy": [int(v) for v in g["energy"]],
        "rejected": {r: [int(v) for v in g["rejected"][r]] for r in REJECT_REASONS},
    }
    if all(k in g for k in ECON_GAME_FIELDS) and "energy_max_end" in g:
        for k in ECON_GAME_FIELDS:
            rec[k] = [int(v) for v in g[k]]
        rec["energy_max_end"] = int(g["energy_max_end"])
    return rec


def check_against_eval_metrics(games: list[dict], metrics: dict, where: str) -> None:
    """逐局求和必须与 danmaku_eval 自己的档位合计一致（防止字段错位）。"""
    for i, p in enumerate(PATTERNS):
        pm = metrics["patterns"][p]
        if sum(g["accepted"][i] for g in games) != int(pm["accepted"]) or \
                sum(g["energy"][i] for g in games) != int(pm["energy_spent"]) or \
                any(sum(g["rejected"][r][i] for g in games) != int(pm["rejected"][r]) for r in REJECT_REASONS):
            raise SystemExit("%s：逐局求和与 danmaku_eval 档位合计不一致（%s）" % (where, p))
    if sum(g["kills"] for g in games) != int(metrics["kills_total"]):
        raise SystemExit("%s：逐局击倒求和与 kills_total 不一致" % where)


def run_cell(params: dict, patch_version: int | None, proxy: str, tier: TierSpec, seeds: Sequence[int],
             max_ticks: int, threads: int, eval_exe: str, spec: BossSpec | None = None) -> dict:
    """一个格子（代理 × 档位）。spec 缺省时取内置 PROXIES[proxy]（原行为）；--boss-model 的代理传入自己的 spec。"""
    spec = spec if spec is not None else PROXIES[proxy]
    settings = EvalSettings(bosses=[spec], tiers=[tier], max_ticks=max_ticks, threads=threads,
                            eval_exe=eval_exe, patch_version=patch_version)
    inp = build_eval_input(params, spec, seeds, settings, threads)
    t0 = time.perf_counter()
    res = call_danmaku_eval(inp, eval_exe)
    wall = time.perf_counter() - t0
    tr = res["tiers"][0]
    games = [game_record(g, proxy, tier.name) for g in tr["games"]]
    if [g["seed"] for g in games] != [int(s) for s in seeds]:
        raise SystemExit("%s/%s：种子顺序与输入不一致" % (proxy, tier.name))
    check_against_eval_metrics(games, tr["metrics"], "%s/%s" % (proxy, tier.name))
    return {
        "data_source": "AI virtual players (danmaku_eval), not human data",
        "proxy": proxy, "tier": tier.name,
        "boss": spec.to_eval() | ({"model": rel(resolve(spec.model))} if spec.model else {}),
        "student_model": rel(resolve(tier.model)) if tier.model else None, "mix_permille": tier.mix if tier.model else 0,
        "config_hash": tr.get("config_hash"), "student_model_hash": tr.get("student_model_hash"),
        "setup": res.get("setup", {}), "seeds": [int(s) for s in seeds], "max_ticks": max_ticks,
        "threads": threads, "wall_sec": wall, "games": games,
        # 满能量空转 tick / 全部对局 tick（danmaku_eval 档位合计，来自 DemoRunStats.energy_full_idle_ticks）
        "energy_full_idle_ratio": float(tr["metrics"].get("energy_full_idle_ratio", float("nan"))),
    }


# ---------------------------------------------------------------- 汇总

def gpa37_outcomes(games: list[dict]) -> dict:
    """P(死亡前累计击倒 ≥124)（规划 §3 的 40% 目标口径）在删失数据下的报告。

    依据：累计击倒只增不减（world.c 只对 students_defeated 做 ++），无尽模式只以 Boss 死亡结束，
    所以每局的“死亡前累计击倒 ≥124”按截断时状态分三类：
    - 已定达成 reached：kills ≥124（不论 Boss 已死还是被截断，最终必然 ≥124）；
    - 已定失败 failed：Boss 已死且 kills <124；
    - 未决 undecided：被截断且 kills <124（删失，最终结果不可知，不算成失败）。
    点估计只能给区间：下界 = reached/n（未决全按未达成），上界 = (reached+undecided)/n（未决全按达成）；
    undecided = 0 时上下界重合，即确定值。
    """
    n = len(games)
    reached = sum(1 for g in games if g["kills"] >= GPA_KILLS)
    failed = sum(1 for g in games if g["boss_dead"] and g["kills"] < GPA_KILLS)
    undecided = sum(1 for g in games if g["truncated"] and g["kills"] < GPA_KILLS)
    if reached + failed + undecided != n or any(g["boss_dead"] == g["truncated"] for g in games):
        raise SystemExit("逐局结束状态异常：每局必须恰为 Boss 死亡或截断之一（达成 %d + 失败 %d + 未决 %d ≠ %d）" % (
            reached, failed, undecided, n))
    decided = reached + failed
    dead_in_cap = sum(1 for g in games if g["boss_dead"] and g["kills"] >= GPA_KILLS)
    nan = float("nan")
    lo_p = reached / n if n else nan
    hi_p = (reached + undecided) / n if n else nan
    return {
        "threshold_kills": GPA_KILLS, "n": n,
        "reached": reached, "failed": failed, "undecided": undecided,
        "resolved": n > 0 and undecided == 0,
        "bounds": {"lower": lo_p, "upper": hi_p,
                   # 外包区间：下界取 Wilson(reached, n) 的下限，上界取 Wilson(reached+undecided, n) 的上限
                   "wilson95_envelope": [wilson(reached, n)[0], wilson(reached + undecided, n)[1]],
                   "def": "P(死亡前累计击倒≥124) 的删失界：[已定达成/n, (已定达成+未决)/n]；未决=0 时为确定值"},
        "decided_only": {"k": reached, "n": decided, "p": reached / decided if decided else nan,
                         "wilson95": wilson(reached, decided),
                         "def": "只用已定局：已定达成/(已定达成+已定失败)；未决局是存活更久的局，删失与结果相关，"
                                "此值不保证无偏，仅作参考"},
        "dead_within_cap_and_reach": {"k": dead_in_cap, "n": n, "p": dead_in_cap / n if n else nan,
                                      "def": "max_ticks 内 Boss 死亡且累计击倒 ≥124 的局数 / 总局数；"
                                             "不是 40% 目标口径（会漏掉截断时已 ≥124 的局）"},
    }


def summarize(games: list[dict], max_ticks: int) -> dict:
    n = len(games)
    acc = [sum(g["accepted"][i] for g in games) for i in range(4)]
    en = [sum(g["energy"][i] for g in games) for i in range(4)]
    rej = {r: [sum(g["rejected"][r][i] for g in games) for i in range(4)] for r in REJECT_REASONS}
    ta, te = sum(acc), sum(en)
    dead = sum(1 for g in games if g["boss_dead"])
    trunc = sum(1 for g in games if g["truncated"])
    other = n - dead - trunc  # 理论上应为 0（无尽模式只有 Boss 死亡结束，或评估截断）
    gpa = gpa37_outcomes(games)
    total_ticks = sum(g["ticks"] for g in games)
    surv = [g["ticks"] / TICKS_PER_SEC for g in games]
    med = median(surv)
    return {
        "games": n, "boss_dead": dead, "truncated": trunc, "ended_other": other,
        "patterns": {p: {"accepted": acc[i], "energy_spent": en[i],
                         "use_share": acc[i] / ta if ta else 0.0, "energy_share": en[i] / te if te else 0.0,
                         "rejected": {r: rej[r][i] for r in REJECT_REASONS}}
                     for i, p in enumerate(PATTERNS)},
        "p_gpa37": gpa,
        "survival_sec": {"median": med, "median_censored": trunc * 2 >= n and n > 0,
                         "censored_at": max_ticks / TICKS_PER_SEC,
                         "mean": sum(surv) / n if n else float("nan")},
        "kills": {"median": median([g["kills"] for g in games]), "total": sum(g["kills"] for g in games)},
        "kills_per_min": sum(g["kills"] for g in games) / (total_ticks / TICKS_PER_SEC / 60.0) if total_ticks else 0.0,
        "game_seconds_total": total_ticks / TICKS_PER_SEC,
    }


def summarize_all(cells: dict, tiers: Sequence[str], proxies: Sequence[str], max_ticks: int) -> dict:
    """按格、按代理合并、按档位合并、全部合并（各格种子数相同，合并即计数直接相加）。"""
    out = {"cells": {}, "by_proxy": {}, "by_tier": {}, "all": None}
    for px in proxies:
        out["cells"][px] = {t: summarize(cells[px][t]["games"], max_ticks) for t in tiers}
        out["by_proxy"][px] = summarize([g for t in tiers for g in cells[px][t]["games"]], max_ticks)
    for t in tiers:
        out["by_tier"][t] = summarize([g for px in proxies for g in cells[px][t]["games"]], max_ticks)
    out["all"] = summarize([g for px in proxies for t in tiers for g in cells[px][t]["games"]], max_ticks)
    return out


def _pct(x: float) -> str:
    return "%.0f" % (100 * x)


def _row(label: str, s: dict) -> str:
    use = "/".join(_pct(s["patterns"][p]["use_share"]) for p in PATTERNS)
    ene = "/".join(_pct(s["patterns"][p]["energy_share"]) for p in PATTERNS)
    g = s["p_gpa37"]
    b, d = g["bounds"], g["decided_only"]
    med = s["survival_sec"]["median"]
    med_s = ("≥%.0f" % med) if s["survival_sec"]["median_censored"] else "%.0f" % med
    # 未决 = 0 时界重合，标“确定”；否则只给 [下界, 上界]，不给单点
    bound_s = ("%.3f（确定）" % b["lower"]) if g["resolved"] else "[%.3f, %.3f]" % (b["lower"], b["upper"])
    dec_s = ("%.3f [%.3f, %.3f]" % (d["p"], d["wilson95"][0], d["wilson95"][1])) if d["n"] else "—"
    return "| %s | %d | %s | %s | %d/%d/%d | %s | [%.3f, %.3f] | %s (%d) | %d | %s | %.1f | %.2f |" % (
        label, s["games"], use, ene, g["reached"], g["failed"], g["undecided"], bound_s,
        b["wilson95_envelope"][0], b["wilson95_envelope"][1], dec_s, d["n"], s["truncated"],
        med_s, s["kills"]["median"], s["kills_per_min"])


def markdown_table(summary: dict, tiers: Sequence[str], proxies: Sequence[str]) -> str:
    head = ("| 格 | 局 | 次数占比 桃/课/金/淋 % | 能量占比 桃/课/金/淋 % | 死亡前≥124 达成/失败/未决 | "
            "P(死亡前≥124) [下界, 上界] | 界的 Wilson95 外包 | 仅已定局 p [Wilson95] (已定局数) | 截断 | "
            "中位存活 s | 中位击倒 | 每分钟击倒 |\n"
            "|---|---|---|---|---|---|---|---|---|---|---|---|")
    note = ("\n\n口径：P(死亡前累计击倒≥124)。达成 = kills≥124（含截断局，击倒只增不减、无尽模式只以 Boss 死亡结束，"
            "故必然达成）；失败 = Boss 已死且 <124；未决 = 截断且 <124（删失，不算失败）。"
            "[下界, 上界] = [达成/局, (达成+未决)/局]，未决为 0 时标“确定”。"
            "仅已定局 = 达成/(达成+失败)，未决局存活更久、删失与结果相关，此值不保证无偏，仅参考。"
            "数据：AI 虚拟玩家对局，不是真人数据。")
    lines = [head]
    for px in proxies:
        for t in tiers:
            lines.append(_row("%s×%s" % (px, t), summary["cells"][px][t]))
    for px in proxies:
        lines.append(_row("%s 合并" % px, summary["by_proxy"][px]))
    for t in tiers:
        lines.append(_row("%s 合并" % t, summary["by_tier"][t]))
    lines.append(_row("全部合并", summary["all"]))
    return "\n".join(lines) + note


# ---------------------------------------------------------------- 自测

def selftest(params: dict, patch_version: int | None, eval_exe: str, proxy: str = "nn_b1_07630", tier: str = "t1",
             n_seeds: int = 8, max_ticks: int = TEN_MIN_TICKS, threads: int = 4, table: dict | None = None) -> bool:
    """同一格 n 个种子，1 线程与 threads 线程的逐局记录必须逐位相同（JSON 序列化后字节比较）。"""
    spec = (table or PROXIES)[proxy]
    ts = tier_specs([tier])[0]
    seeds = list(range(1, n_seeds + 1))
    a = run_cell(params, patch_version, proxy, ts, seeds, max_ticks, 1, eval_exe, spec=spec)
    b = run_cell(params, patch_version, proxy, ts, seeds, max_ticks, threads, eval_exe, spec=spec)
    ja = json.dumps(a["games"], sort_keys=True).encode("utf-8")
    jb = json.dumps(b["games"], sort_keys=True).encode("utf-8")
    same = ja == jb and a["config_hash"] == b["config_hash"]
    print("自测 %s×%s %d 种子 max_ticks=%d：1 线程 %.2fs，%d 线程 %.2fs，逐局记录%s（%d 字节，config_hash %s）" % (
        proxy, tier, n_seeds, max_ticks, a["wall_sec"], threads, b["wall_sec"], "逐位相同" if same else "不一致",
        len(ja), a["config_hash"]))
    return same


# ---------------------------------------------------------------- 主程序

def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="经济系统 v2 P0 只读长局评估（AI 虚拟玩家对局，不是真人数据）")
    ap.add_argument("--tiers", nargs="+", default=list(ALL_TIERS), help="学生档位（默认 t0 t1 t2 t3）")
    ap.add_argument("--proxies", nargs="+", default=None,
                    help="Boss 代理（默认 casual skilled nn_b1_07630，外加全部 --boss-model 名字）")
    ap.add_argument("--boss-model", action="append", default=[], metavar="NAME=PATH",
                    help="追加一个 NN Boss 代理（UDNN1 .udnn，kind=model，与 nn_b1_07630 同一装载路径），可重复；"
                         "NAME 不得与内置代理重名")
    ap.add_argument("--seeds", type=int, default=None, help="种子数 N：使用 first..first+N-1（默认 1024；--quick 为 16）")
    ap.add_argument("--first-seed", type=int, default=1, help="首个种子（默认 1）")
    ap.add_argument("--max-ticks", type=int, default=TEN_MIN_TICKS, help="每局 tick 上限（默认 36000 = 10 分钟）")
    ap.add_argument("--threads", type=int, default=4, help="danmaku_eval OpenMP 线程（默认 4）")
    ap.add_argument("--out", default=None, help="输出目录（默认 %s；--quick 默认加 -quick 后缀）" % DEFAULT_OUT)
    ap.add_argument("--params", default=DEFAULT_PATCH, help="参数/补丁 JSON（默认线上 v7 补丁文件）")
    ap.add_argument("--no-cost-check", action="store_true", help="不校验 35/54/13/82（换参数做对照时用）")
    ap.add_argument("--eval-exe", default=DEFAULT_EVAL_EXE)
    ap.add_argument("--quick", action="store_true", help="快速冒烟：16 种子 × 全部档位与代理")
    ap.add_argument("--selftest", action="store_true",
                    help="只跑确定性自测：对 --proxies × --tiers 的第一个代理/档位（默认 nn_b1_07630×t1），"
                         "--seeds 个种子（默认 8），1 线程 vs --threads 线程")
    a = ap.parse_args(argv)
    utf8_stdout()
    ptab = proxy_table([parse_boss_model(s) for s in a.boss_model])
    extra_names = [n for n in ptab if n not in PROXIES]
    proxies_given = a.proxies is not None
    if not proxies_given:
        a.proxies = list(ALL_PROXIES) + extra_names
    unknown = [p for p in a.proxies if p not in ptab]
    if unknown:
        raise SystemExit("未知 Boss 代理 %s（可用：%s；自定义模型用 --boss-model NAME=PATH）" % (
            unknown, ", ".join(ptab)))
    if len(set(a.proxies)) != len(a.proxies):
        raise SystemExit("--proxies 有重复：%s" % a.proxies)
    for n in extra_names:
        mi = model_identity(ptab[n].model)
        print("自定义 Boss 代理 %s：%s sha256 %s FNV-1a %d" % (n, mi["model"], mi["model_sha256"], mi["model_fnv1a32"]))

    if not os.path.isfile(resolve(a.eval_exe)):
        raise SystemExit("找不到 %s：先 bash tools/train/env/build.sh" % a.eval_exe)
    params, pinfo = load_v7(a.params, check_costs=not a.no_cost_check)
    patch_version = pinfo["version"] if pinfo["version"] and pinfo["version"] >= 7 else None
    print("参数：%s（v%s「%s」，%d 键）sha256 %s%s；参数指纹 %s" % (
        pinfo["file"], pinfo["version"], pinfo["name"], pinfo["n_params"], pinfo["sha256"],
        "（与 CONTRACT 记录前 16 位一致）" if pinfo["contract_sha16_match"] else "（与 CONTRACT 记录不同）",
        pinfo["params_key"]))
    if "web_patch" in pinfo:
        print("内嵌补丁 %s：v%s，params %s" % (pinfo["web_patch"]["file"], pinfo["web_patch"]["version"],
                                          "逐项相同" if pinfo["web_patch"]["params_equal"] else "不同"))
    print("费用 桃/课/金/淋 = %s" % "/".join("%g" % pinfo["costs"][p] for p in PATTERNS))
    print("数据口径：AI 虚拟玩家对局（danmaku_eval），不是真人数据。")

    if a.selftest:
        ok = selftest(params, patch_version, a.eval_exe,
                      proxy=a.proxies[0] if (proxies_given or extra_names) else "nn_b1_07630",
                      tier=a.tiers[0] if a.tiers != list(ALL_TIERS) else "t1",
                      n_seeds=a.seeds if a.seeds is not None else 8, max_ticks=a.max_ticks, threads=a.threads,
                      table=ptab)
        return 0 if ok else 1

    n = a.seeds if a.seeds is not None else (16 if a.quick else 1024)
    seeds = list(range(a.first_seed, a.first_seed + n))
    out_dir = resolve(a.out or (DEFAULT_OUT + ("-quick" if a.quick else "")))
    tiers = tier_specs(a.tiers)
    tnames = [t.name for t in tiers]
    proxies = list(a.proxies)
    print("矩阵：代理 %s × 档位 %s × 种子 %d..%d（%d 个，逐一递增，所有格子共用）；max_ticks %d；线程 %d；输出 %s" % (
        proxies, tnames, seeds[0], seeds[-1], n, a.max_ticks, a.threads, rel(out_dir)))

    cells: dict = {px: {} for px in proxies}
    t_all = time.perf_counter()
    sim_ticks = 0
    for px in proxies:
        for ts in tiers:
            c = run_cell(params, patch_version, px, ts, seeds, a.max_ticks, a.threads, a.eval_exe, spec=ptab[px])
            cells[px][ts.name] = c
            write_json(os.path.join(out_dir, "raw", px, ts.name + ".json"), c)
            ticks = sum(g["ticks"] for g in c["games"])
            sim_ticks += ticks
            print("  %s×%s：%d 局 %.2fs（%.1f 局/秒，%.0f 万 tick/秒）config_hash %s" % (
                px, ts.name, len(c["games"]), c["wall_sec"], len(c["games"]) / max(c["wall_sec"], 1e-9),
                ticks / max(c["wall_sec"], 1e-9) / 1e4, c["config_hash"]), flush=True)
    wall = time.perf_counter() - t_all
    total_games = n * len(proxies) * len(tiers)
    summary = summarize_all(cells, tnames, proxies, a.max_ticks)
    table = markdown_table(summary, tnames, proxies)
    doc = {
        "data_source": "AI virtual players (danmaku_eval), not human data",
        "plan": "docs/final-sprint/economy-v2-plan.md §5 P0",
        "command": "tools/balance/longrun.py " + " ".join(sys.argv[1:] if argv is None else list(argv)),
        "params": pinfo, "patch_version_sent": patch_version,
        "seeds": {"first": seeds[0], "count": n, "rule": "first..first+count-1 逐一递增，所有格子共用"},
        "max_ticks": a.max_ticks, "threads": a.threads,
        "eval_exe": rel(resolve(a.eval_exe)), "eval_exe_sha256": file_sha256(resolve(a.eval_exe)),
        "proxies": {px: {"kind": ptab[px].kind, "preset": ptab[px].preset,
                         "model": rel(resolve(ptab[px].model)) if ptab[px].model else None,
                         "model_sha256": file_sha256(resolve(ptab[px].model)) if ptab[px].model else None,
                         "builtin": px in PROXIES}
                    for px in proxies},
        "tiers": {t.name: {"model": rel(resolve(t.model)) if t.model else None, "mix": t.mix if t.model else 0,
                           "config_hash": cells[proxies[0]][t.name]["config_hash"],
                           "student_model_hash": cells[proxies[0]][t.name]["student_model_hash"]} for t in tiers},
        "definitions": {
            "use_share": "该招 accepted 次数 / 四招 accepted 合计（主口径）",
            "energy_share": "该招能量消耗 / 四招能量合计（辅口径）",
            "p_gpa37": "P(死亡前累计击倒≥124)（规划 §3 的 40% 口径）。击倒单调不减、无尽模式只以 Boss 死亡结束，"
                       "故 reached=kills≥124（含截断局，必然达成）、failed=Boss 已死且<124、undecided=截断且<124（删失，"
                       "不算失败）",
            "p_gpa37.bounds": "[reached/n, (reached+undecided)/n]；undecided=0 时 resolved=true，为确定值",
            "p_gpa37.bounds.wilson95_envelope": "[Wilson(reached,n) 下限, Wilson(reached+undecided,n) 上限]",
            "p_gpa37.decided_only": "reached/(reached+failed) 及 Wilson95；删失与结果相关，不保证无偏，仅参考",
            "p_gpa37.dead_within_cap_and_reach": "max_ticks 内死亡且 ≥124 / n；不是 40% 口径",
            "wilson95": "Wilson 得分区间，z=1.959964：(p + z²/2n ± z·sqrt(p(1−p)/n + z²/4n²)) / (1 + z²/n)",
            "survival_sec.median": "逐局 ticks/60 的中位数；截断局按 max_ticks 计（删失），截断 ≥ 一半时 median_censored=true 只是下界",
            "kills_per_min": "全部击倒 / (全部对局 tick / 3600)，按对局内时间，不按墙钟",
        },
        "throughput": {"games": total_games, "wall_sec": wall, "games_per_sec": total_games / max(wall, 1e-9),
                       "sim_ticks_per_sec": sim_ticks / max(wall, 1e-9)},
        "summary": summary,
        "table_md": table,
    }
    write_json(os.path.join(out_dir, "summary.json"), doc)
    print()
    print(table)
    print()
    print("吞吐：%d 局 / %.1f s = %.2f 局/秒（%.0f 万 tick/秒，%d 线程）" % (
        total_games, wall, total_games / max(wall, 1e-9), sim_ticks / max(wall, 1e-9) / 1e4, a.threads))
    print("已写：%s 与 %s" % (rel(os.path.join(out_dir, "summary.json")), rel(os.path.join(out_dir, "raw"))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
