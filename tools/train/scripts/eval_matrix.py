"""僵局矩阵评估（任务 stalemate-matrix）。数据全部是 AI 虚拟玩家对局，不是真人数据。

用途：同一批留出种子下，把「Boss × 补丁 × 学生档 × 口径」排成矩阵，输出逐局数组，便于
(a) 复现部署口径与训练环境口径互相矛盾的僵局，(b) 按结果签名看有效不同局数，(c) 归因。
三种口径复用现有脚本的挂接点：
  deploy    danmaku_eval 部署路径（t0 脚本学生 + t1–t4 UDNN 学生，确定性）；逐局 student_hits 不可得；
  rand0.25  训练环境路径（numpy 前向），参数随机化 0.25，学生 argmax；只支持 UDNN 学生；
  sample    训练环境路径，学生 softmax 采样（--sample-seed），不随机化参数；只支持 UDNN 学生。
某口径对某档不支持时写一条 {"unsupported": true, "reason": ...} 的 cell，不静默跳过。

deploy cell 额外导出诊断字段（数值全部取自 danmaku_eval 的 tier metrics，缺失写 null 并登记到
per_game_missing，不补造）：
  deployed              每局累计部署学生数（danmaku_eval 逐局字段）；
  waves_cleared         每局已清波数。danmaku_eval 没有等价字段，由 deployed 推导：波次累计部署目标
                        为 3,7,12,18,25,33，之后每波 +8（首波 3 人，再 4→8 人）；已清波数 = 累计目标中
                        （除首波外）不超过 deployed 的个数。局在清波后 120 tick 预告期内结束时 deployed
                        仍停在上一波目标，会少算 1 波——这是推导口径的已知局限；
  patterns              每招 {accepted, bullets, hits, kills, energy_spent, kills_per_energy,
                        rejected:{no_energy,busy,geometry,no_target}}，取自 metrics.patterns；
  energy_full_idle_ratio、energy_spent_total  取自 metrics 同名聚合值。

stalemate：deploy 口径下 distinct_games < 8 且 deployed 全等于首波 3 人（或 waves_cleared 全 0）判
true，其余为 false；rand0.25/sample 口径没有部署轨迹，写 null。

path_ratio：同一 boss×patch×tier 同时有 deploy 与 rand0.25 时，两个 cell 都写
kills_per_min(deploy) / kills_per_min(rand0.25)；比值 < 0.5 或 > 2.0 记 path_mismatch=true 并列入
summary.problems（rand0.25 击倒/分为 0 时比值写 null，列为 path_ratio_undefined）。

用法（仓库根目录）：
    .venv/Scripts/python.exe tools/train/scripts/eval_matrix.py \\
        --patch tools/balance/runs/bal7/patch/patch_v7.json \\
        --boss b2=tools/train/runs/boss-b2/models/boss_02289.udnn \\
        --tiers t0,t2,t4 --count 64 --threads 4 --out tools/train/runs/stalemate-matrix/matrix.json
"""
from __future__ import annotations

import argparse
import functools
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, ROOT)

from tools.train import danmaku_vec  # noqa: E402
from tools.train.scripts import eval_student as es  # noqa: E402
from tools.train.scripts import eval_tiers as et  # noqa: E402

DATA_SOURCE = "AI virtual players (danmaku_eval / training env), not human data"
TICKS_PER_MIN = 3600.0
FIELD = [960, 720]
PATTERNS = ("ring", "course", "mine", "shower")
TIER_DIR = os.path.join(ROOT, "apps", "web", "src", "content", "models")
TIER_MODELS = {
    "t1": "t1-s1_00080.udnn",
    "t2": "t2-s1_00960.udnn",
    "t3": "t3-s2_00400.udnn",
    "t4": "t4-s2_02289.udnn",
}
KNOWN_TIERS = ("t0",) + tuple(TIER_MODELS)
MODES = ("deploy", "rand0.25", "sample")
# 波次部署节奏：首波 3，其后 4→8，之后持续 8 人（无尽模式；见 AGENTS.md 与 docs/demo-rules.md）。
WAVE_DEPLOY = (3, 4, 5, 6, 7, 8)
FIRST_WAVE_DEPLOY = WAVE_DEPLOY[0]
LATER_WAVE_DEPLOY = WAVE_DEPLOY[-1]
# 僵局判定与两条执行路径的分叉阈值。
STALEMATE_DISTINCT_LIMIT = 8
PATH_RATIO_LOW = 0.5
PATH_RATIO_HIGH = 2.0
# 去重签名：部署与训练环境可用的字段不同，分别取交集；实际签名只含对局里存在的键。
DEPLOY_SIG = ("ticks", "kills", "boss_hits_taken", "boss_dead", "perk_picks", "deployed")
ENV_SIG = ("ticks", "kills", "boss_hits", "student_hits", "boss_dead", "perk_picks", "deployed")


# ---------------------------------------------------------------- 纯函数

def parse_boss_spec(spec):
    """`标签=路径` -> (标签, 路径)。标签与路径都不能为空。"""
    if not isinstance(spec, str) or "=" not in spec:
        raise ValueError("Boss 写法应为 标签=路径：%r" % (spec,))
    label, path = spec.split("=", 1)
    label, path = label.strip(), path.strip()
    if not label:
        raise ValueError("Boss 标签为空：%r" % (spec,))
    if not path:
        raise ValueError("Boss 路径为空：%r" % (spec,))
    return label, path


def _param_pairs(params):
    """params 可以是对象或 [键, 值] 数组，统一成 [[键, 值], ...]；保留原始数值。"""
    if params is None:
        return []
    if isinstance(params, dict):
        return [[k, v] for k, v in params.items()]
    if isinstance(params, list):
        out = []
        for i, item in enumerate(params):
            if not isinstance(item, (list, tuple)) or len(item) != 2:
                raise ValueError("params[%d] 应为 [键, 值]：%r" % (i, item))
            out.append([item[0], item[1]])
        return out
    raise ValueError("params 必须是对象或 [键, 值] 数组")


def load_patch(path):
    """读补丁 JSON，返回 {path, version, label, params, name}；label 形如 v7。"""
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, dict):
        raise ValueError("补丁必须是 JSON 对象：%s" % path)
    if "params" not in raw:
        raise ValueError("补丁缺少 params：%s" % path)
    version = raw.get("version")
    if version is None:
        label = os.path.splitext(os.path.basename(path))[0]
    else:
        s = str(version).strip()
        label = s if s[:1].lower() == "v" else "v" + s
    return {"path": path, "version": version, "label": label,
            "params": _param_pairs(raw["params"]), "name": raw.get("name")}


def game_signature(game, keys):
    """一局结果签名；缺键跳过，布尔转 0/1，浮点保留 4 位（与既有脚本同口径）。"""
    vals = []
    for k in keys:
        if k not in game:
            continue
        v = game[k]
        if isinstance(v, bool):
            v = int(v)
        vals.append(round(float(v), 4))
    return tuple(vals)


def distinct_games(games, keys=ENV_SIG):
    """按结果签名去重后的局数（NN 对 NN 确定性时即有效样本量）。"""
    return len({game_signature(g, keys) for g in games})


def wave_start_deployed(wave):
    """第 wave 波（1 起）开波时的累计部署人数：3,7,12,18,25,33，之后每波 +8。"""
    if wave < 1:
        return 0
    if wave <= len(WAVE_DEPLOY):
        return sum(WAVE_DEPLOY[:wave])
    return sum(WAVE_DEPLOY) + (wave - len(WAVE_DEPLOY)) * LATER_WAVE_DEPLOY


def waves_cleared_from_deployed(deployed):
    """由每局累计部署人数推导已清波数；deployed 为 None 返回 None。

    累计数到达第 k+1 波开波目标，说明前 k 波都清完、第 k+1 波已派出。局在清波后的 120 tick
    预告期内结束时 deployed 还停在第 k 波目标，会少算 1 波；danmaku_eval 不导出波次字段，
    这是推导口径的已知局限（见模块 docstring）。
    """
    if deployed is None:
        return None
    if deployed < wave_start_deployed(2):
        return 0
    total = sum(WAVE_DEPLOY)
    if deployed < total:
        cleared = 0
        for wave in range(2, len(WAVE_DEPLOY) + 1):
            if wave_start_deployed(wave) > deployed:
                break
            cleared += 1
        return cleared
    return len(WAVE_DEPLOY) - 1 + (deployed - total) // LATER_WAVE_DEPLOY


def _metric_number(obj, key):
    """从 metrics 片段取数值；缺键、非数值或布尔返回 None（不补 0）。"""
    if not isinstance(obj, dict):
        return None
    v = obj.get(key)
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    return float(v)


def _metric_count(obj, key):
    """计数类指标转 int（整数值时），缺失仍为 None。"""
    v = _metric_number(obj, key)
    if v is None:
        return None
    return int(v) if float(v).is_integer() else v


def metrics_fields(metrics):
    """从 danmaku_eval 的 tier metrics 提取 deploy cell 的聚合字段。

    返回 (patterns, energy_full_idle_ratio, energy_spent_total, missing)：
    patterns 以招式为键，值为 {accepted, bullets, hits, kills, energy_spent, kills_per_energy,
    rejected:{no_energy,busy,geometry,no_target}}；metrics 整体缺失时前三个值为 None。
    missing 逐字段登记缺失项（如 patterns.ring.hits），不编造数值。
    """
    if not isinstance(metrics, dict):
        return None, None, None, ["patterns", "energy_full_idle_ratio", "energy_spent_total"]
    missing = []
    src = metrics.get("patterns")
    patterns = None
    if not isinstance(src, dict):
        missing.append("patterns")
    else:
        patterns = {}
        for p in PATTERNS:
            pm = src.get(p)
            rejected = pm.get("rejected") if isinstance(pm, dict) else None
            row = {}
            for f in ("accepted", "bullets", "hits", "kills", "energy_spent"):
                v = _metric_count(pm, f)
                if v is None:
                    missing.append("patterns.%s.%s" % (p, f))
                row[f] = v
            v = _metric_number(pm, "kills_per_energy")
            if v is None:
                missing.append("patterns.%s.kills_per_energy" % p)
            row["kills_per_energy"] = v
            rj = {}
            for f in ("no_energy", "busy", "geometry", "no_target"):
                v = _metric_count(rejected, f)
                if v is None:
                    missing.append("patterns.%s.rejected.%s" % (p, f))
                rj[f] = v
            row["rejected"] = rj
            patterns[p] = row
    idle = _metric_number(metrics, "energy_full_idle_ratio")
    spent = _metric_count(metrics, "energy_spent_total")
    if idle is None:
        missing.append("energy_full_idle_ratio")
    if spent is None:
        missing.append("energy_spent_total")
    return patterns, idle, spent, missing


def deploy_stalemate(distinct, deployed, waves_cleared):
    """deploy 口径僵局判定；数据不足（含 None）时返回 None，不猜。

    条件：有效不同局数 < 8，且（每局部署数都停在第 1 波 3 人，或每局已清波数都是 0）。
    """
    if deployed is None or waves_cleared is None or not deployed:
        return None
    if any(x is None for x in deployed) or any(x is None for x in waves_cleared):
        return None
    if distinct >= STALEMATE_DISTINCT_LIMIT:
        return False
    return all(d == FIRST_WAVE_DEPLOY for d in deployed) or all(w == 0 for w in waves_cleared)


def per_game_arrays(games, mode):
    """把原始逐局记录规范成输出用的 per_game；deploy 口径没有逐局 student_hits。"""
    if mode == "deploy":
        return {
            "kills": [int(g["kills"]) for g in games],
            "ticks": [int(g["ticks"]) for g in games],
            "boss_dead": [int(bool(g["boss_dead"])) for g in games],
            "boss_hits_taken": [int(g["boss_hits_taken"]) for g in games],
            "student_hits": None,
            "perk_picks": [int(g["perk_picks"]) for g in games],
            "accepted": [[int(x) for x in g["accepted"]] for g in games],
            "deployed": [None if "deployed" not in g else int(g["deployed"]) for g in games],
            "waves_cleared": [waves_cleared_from_deployed(
                None if "deployed" not in g else int(g["deployed"])) for g in games],
        }
    if mode in ("rand0.25", "sample"):
        return {
            "kills": [int(g["kills"]) for g in games],
            "ticks": [int(g["ticks"]) for g in games],
            "boss_dead": [int(bool(g["boss_dead"])) for g in games],
            "boss_hits_taken": [int(g["boss_hits"]) for g in games],
            "student_hits": [int(g["student_hits"]) for g in games],
            "perk_picks": [int(g["perk_picks"]) for g in games],
            "accepted": [[int(g["use_" + p]) for p in PATTERNS] for g in games],
        }
    raise ValueError("未知口径：%r" % (mode,))


def make_cell(boss, patch_label, tier, mode, games, metrics=None):
    """由逐局记录生成一个受支持的 cell。

    deploy 口径额外从 danmaku_eval 的 tier metrics 导出 patterns 与能量聚合；metrics 为 None
    或字段缺失时写 null 并登记进 per_game_missing（原有字段一律保留）。rand0.25/sample 口径
    没有部署轨迹，stalemate 写 null。
    """
    if not games:
        raise ValueError("cell 没有对局：%s/%s/%s/%s" % (boss, patch_label, tier, mode))
    kills = [int(g["kills"]) for g in games]
    ticks = [int(g["ticks"]) for g in games]
    dead = [int(bool(g["boss_dead"])) for g in games]
    total_ticks = sum(ticks)
    sig = DEPLOY_SIG if mode == "deploy" else ENV_SIG
    per_game = per_game_arrays(games, mode)
    cell = {
        "boss": boss,
        "patch": patch_label,
        "tier": tier,
        "mode": mode,
        "games": len(games),
        "distinct_games": distinct_games(games, sig),
        "stalemate": None,
        "kills_per_min": float(sum(kills) / (total_ticks / TICKS_PER_MIN)) if total_ticks else 0.0,
        "boss_dead_rate": float(sum(dead) / len(games)),
        "kills_3min_median": float(statistics.median(kills)),
        "per_game": per_game,
    }
    if mode == "deploy":
        patterns, idle, spent, missing = metrics_fields(metrics)
        missing = ["student_hits"] + missing
        deployed, waves = per_game["deployed"], per_game["waves_cleared"]
        if any(x is None for x in deployed):
            for f in ("deployed", "waves_cleared"):
                if f not in missing:
                    missing.append(f)
        cell["patterns"] = patterns
        cell["energy_full_idle_ratio"] = idle
        cell["energy_spent_total"] = spent
        cell["stalemate"] = deploy_stalemate(cell["distinct_games"], deployed, waves)
        cell["per_game_missing"] = missing
    return cell


def annotate_path_ratios(cells):
    """给同时有 deploy 与 rand0.25 的 boss×patch×tier 配对比值，返回 summary.problems。

    两个 cell 都写 path_ratio 与 path_mismatch；比值 < 0.5 或 > 2.0（严格）算分叉。
    rand0.25 击倒/分为 0 时比值无定义：path_ratio/path_mismatch 写 null 并记一条
    path_ratio_undefined。没有配对的 cell 不加这两个字段。
    """
    pairs = {}
    for c in cells:
        if c.get("unsupported") or c.get("mode") not in ("deploy", "rand0.25"):
            continue
        pairs.setdefault((c["boss"], c["patch"], c["tier"]), {})[c["mode"]] = c
    problems = []
    for boss, patch, tier in sorted(pairs):
        pair = pairs[(boss, patch, tier)]
        if "deploy" not in pair or "rand0.25" not in pair:
            continue
        dep, env = pair["deploy"], pair["rand0.25"]
        kd, ke = float(dep["kills_per_min"]), float(env["kills_per_min"])
        ratio = (kd / ke) if ke > 0.0 else None
        if ratio is None:
            mismatch = None
            problems.append({"kind": "path_ratio_undefined", "boss": boss, "patch": patch, "tier": tier,
                             "kills_per_min_deploy": kd, "kills_per_min_rand0.25": ke,
                             "note": "rand0.25 击倒/分为 0，kpm 比值无定义"})
        else:
            mismatch = ratio < PATH_RATIO_LOW or ratio > PATH_RATIO_HIGH
            if mismatch:
                problems.append({"kind": "path_mismatch", "boss": boss, "patch": patch, "tier": tier,
                                 "path_ratio": ratio, "kills_per_min_deploy": kd,
                                 "kills_per_min_rand0.25": ke})
        for c in (dep, env):
            c["path_ratio"] = ratio
            c["path_mismatch"] = mismatch
    return problems


def unsupported_cell(boss, patch_label, tier, mode, reason):
    """某口径对某档不支持的显式记录（不静默跳过）。"""
    return {"boss": boss, "patch": patch_label, "tier": tier, "mode": mode,
            "unsupported": True, "stalemate": None, "reason": str(reason)}


def parse_tiers(text):
    """`t0,t2,t4` -> ["t0", "t2", "t4"]；去重保序，未知档报错。"""
    tiers = [t.strip() for t in str(text).split(",") if t.strip()]
    bad = [t for t in tiers if t not in KNOWN_TIERS]
    if bad:
        raise ValueError("未知学生档：%s（可用：%s）" % (", ".join(bad), ", ".join(KNOWN_TIERS)))
    out = []
    for t in tiers:
        if t not in out:
            out.append(t)
    return out


def parse_modes(text):
    """`deploy,rand0.25` -> {"deploy", "rand0.25"}；空串表示不跳过任何口径。"""
    modes = [m.strip() for m in str(text or "").split(",") if m.strip()]
    bad = [m for m in modes if m not in MODES]
    if bad:
        raise ValueError("未知口径：%s（可用：%s）" % (", ".join(bad), ", ".join(MODES)))
    return set(modes)


# ---------------------------------------------------------------- 执行

def run_deploy(patch, boss_path, tiers, seeds, a):
    """跑一次 danmaku_eval，返回 ({档位: 逐局列表}, {档位: tier metrics}, {档位: 不支持原因})。"""
    models, unsupported = [], {}
    for t in tiers:
        if t == "t0":
            models.append({"name": "t0", "model": None})
            continue
        p = os.path.join(TIER_DIR, TIER_MODELS[t])
        if not os.path.exists(p):
            unsupported[t] = "deploy 学生模型不存在：%s" % p
            continue
        models.append({"name": t, "model": os.path.abspath(p), "mix": 1000})
    if not models:
        return {}, unsupported
    inp = {"boss": {"kind": "model", "model": os.path.abspath(boss_path)},
           "seeds": [int(s) for s in seeds], "max_ticks": a.max_ticks, "perks": True,
           "field": list(FIELD), "params": patch["params"], "threads": a.threads,
           "student_tiers": models}
    if patch["version"] is not None:
        inp["patch_version"] = patch["version"]
    with tempfile.TemporaryDirectory() as td:
        ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f, ensure_ascii=False)
        r = subprocess.run([os.path.abspath(a.eval_exe), ip, "-o", op], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit("danmaku_eval 失败（%d）：%s" % (r.returncode, r.stderr[-2000:]))
        with open(op, "r", encoding="utf-8") as f:
            res = json.load(f)
    return ({t["name"]: t["games"] for t in res["tiers"]},
            {t["name"]: t.get("metrics") for t in res["tiers"]}, unsupported)


def run_env(patch, boss_path, tier, mode, seeds, a):
    """训练环境路径一档一口径；返回逐局列表。"""
    model_path = os.path.join(TIER_DIR, TIER_MODELS[tier])
    policy = et.make_policy(os.path.abspath(model_path), a.sample_seed if mode == "sample" else None)
    orig = es.DanmakuVecEnv
    es.DanmakuVecEnv = functools.partial(danmaku_vec.DanmakuVecEnv,
                                         patch=os.path.abspath(patch["path"]),
                                         opponent=os.path.abspath(boss_path))
    try:
        _, games = es.eval_env_path(policy, seeds, 0.25 if mode == "rand0.25" else 0.0,
                                    a.max_ticks, True, a.threads)
    finally:
        es.DanmakuVecEnv = orig
    want = -1  # 指定 UDNN 对手时核心的 boss_preset 为 -1（非脚本预设）
    if not all(int(g.get("boss_preset", want)) == want for g in games):
        raise RuntimeError("训练环境对局的 Boss 不是指定 UDNN 对手：%s" % boss_path)
    return games


def line(tag, cell):
    if cell.get("unsupported"):
        print("%-32s unsupported: %s" % (tag, cell["reason"]), flush=True)
        return
    print("%-32s games %2d distinct %2d kpm %6.2f dead %.3f median %5.1f%s" % (
        tag, cell["games"], cell["distinct_games"], cell["kills_per_min"],
        cell["boss_dead_rate"], cell["kills_3min_median"],
        "  STALEMATE" if cell.get("stalemate") else ""), flush=True)


def build_cells(patches, bosses, tiers, seeds, a):
    skipped = parse_modes(a.skip_modes)
    cells = []
    for patch in patches:
        for boss_label, boss_path in bosses:
            t0 = time.time()
            if "deploy" not in skipped:
                games_by_tier, metrics_by_tier, unsupported = run_deploy(patch, boss_path, tiers, seeds, a)
                for t in tiers:
                    if t in unsupported:
                        c = unsupported_cell(boss_label, patch["label"], t, "deploy", unsupported[t])
                    elif t in games_by_tier:
                        c = make_cell(boss_label, patch["label"], t, "deploy", games_by_tier[t],
                                      metrics_by_tier.get(t))
                    else:
                        c = unsupported_cell(boss_label, patch["label"], t, "deploy",
                                             "danmaku_eval 没有返回该档结果")
                    cells.append(c)
                    line("[%s %s %s deploy]" % (boss_label, patch["label"], t), c)
            for mode in ("rand0.25", "sample"):
                if mode in skipped:
                    continue
                for t in tiers:
                    if t == "t0":
                        c = unsupported_cell(boss_label, patch["label"], t, mode,
                                             "训练环境口径无法加载脚本学生 t0（学生必须是 UDNN 模型）")
                    else:
                        mp = os.path.join(TIER_DIR, TIER_MODELS[t])
                        if not os.path.exists(mp):
                            c = unsupported_cell(boss_label, patch["label"], t, mode,
                                                 "学生模型不存在：%s" % mp)
                        else:
                            c = make_cell(boss_label, patch["label"], t, mode,
                                          run_env(patch, boss_path, t, mode, seeds, a))
                    cells.append(c)
                    line("[%s %s %s %s]" % (boss_label, patch["label"], t, mode), c)
            print("-- %s %s 完成 %.0fs" % (boss_label, patch["label"], time.time() - t0), flush=True)
    return cells


def _rel(path):
    try:
        return os.path.relpath(os.path.abspath(path), ROOT).replace("\\", "/")
    except ValueError:
        return os.path.abspath(path)


def main(argv=None):
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="Boss × 补丁 × 学生档 × 口径 僵局矩阵（AI 虚拟玩家对局）")
    ap.add_argument("--patch", action="append", required=True,
                    help="补丁 JSON，可重复；取 params 与 version")
    ap.add_argument("--boss", action="append", required=True,
                    help="label=PATH，UDNN1 Boss 模型，可重复")
    ap.add_argument("--tiers", default="t0,t2,t4", help="逗号分隔，t0–t4；默认 t0,t2,t4")
    ap.add_argument("--count", type=int, default=64)
    ap.add_argument("--first-seed", type=int, default=2000001)
    ap.add_argument("--max-ticks", type=int, default=10800)
    ap.add_argument("--threads", type=int, default=4, help="线程数，最多 4")
    ap.add_argument("--sample-seed", type=int, default=20261209)
    ap.add_argument("--skip-modes", default="", help="逗号分隔，deploy,rand0.25,sample 的子集")
    ap.add_argument("--eval-exe", default=os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe"))
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)

    if a.count < 1:
        ap.error("--count 必须 >= 1")
    if a.threads < 1:
        ap.error("--threads 必须 >= 1")
    if a.threads > 4:
        print("提示：--threads %d 超过本项目上限 4，按 4 运行" % a.threads, flush=True)
        a.threads = 4
    try:
        tiers = parse_tiers(a.tiers)
        skipped = parse_modes(a.skip_modes)
    except ValueError as e:
        ap.error(str(e))
    if not tiers:
        ap.error("--tiers 不能为空")
    if "deploy" not in skipped and not os.path.exists(a.eval_exe):
        ap.error("danmaku_eval 不存在：%s（先构建 tools/train/env；或跳过 deploy 口径）" % a.eval_exe)

    patches = []
    for p in a.patch:
        try:
            patches.append(load_patch(p))
        except (OSError, ValueError) as e:
            ap.error("补丁读取失败：%s" % e)
    bosses = []
    for spec in a.boss:
        try:
            label, path = parse_boss_spec(spec)
        except ValueError as e:
            ap.error(str(e))
        if not os.path.exists(path):
            ap.error("Boss 模型不存在：%s" % path)
        bosses.append((label, path))
    seeds = list(range(a.first_seed, a.first_seed + a.count))

    cells = build_cells(patches, bosses, tiers, seeds, a)
    problems = annotate_path_ratios(cells)
    stalemate_cells = [{"boss": c["boss"], "patch": c["patch"], "tier": c["tier"], "mode": c["mode"]}
                       for c in cells if c.get("stalemate")]
    out = {
        "data_source": DATA_SOURCE,
        "seeds": {"first": seeds[0], "count": len(seeds)},
        "max_ticks": a.max_ticks,
        "field": list(FIELD),
        "perks": True,
        "threads": a.threads,
        "sample_seed": a.sample_seed,
        "patches": [{"label": p["label"], "version": p["version"], "path": _rel(p["path"])} for p in patches],
        "bosses": [{"label": l, "path": _rel(p)} for l, p in bosses],
        "summary": {
            "path_mismatch_count": sum(1 for p in problems if p["kind"] == "path_mismatch"),
            "problems": problems,
            "stalemate_cells": stalemate_cells,
        },
        "cells": cells,
    }
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print("写出 %s（%d 个 cell）" % (a.out, len(cells)), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
