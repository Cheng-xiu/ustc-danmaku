"""CMA-ES 配置搜索（第二环）。可断点续跑；每个候选一行 CSV 日志；结束后取前 N 名（默认 3）。

用法：
    .venv/Scripts/python.exe -m tools.balance.search --config tools/balance/configs/dryrun.json \\
        --out tools/balance/runs/dryrun [--resume] [--generations 10] [--max-minutes 12]

运行目录内容：
    config.used.json  实际使用的配置（含命令行覆盖）    param_table.json  sim --dump-params 快照
    space.json        搜索空间（键、区间、步长、基线）  baseline.json     基线（当前配置）的指标与目标值
    log.csv           每个候选一行                       candidates.jsonl  每个候选的完整参数、目标值与指标
    state.pkl         CMA-ES 状态 + numpy 随机数状态     top.json          前 N 名候选
数据口径：AI 虚拟玩家对局（danmaku_eval），不是真人数据；人类项另读真人占比文件。
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import pickle
import sys
import time
from typing import Sequence

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance import objective as obj  # noqa: E402
from tools.balance.common import PATTERNS, canonical_params_key, read_json, rel, resolve, utf8_stdout, write_json  # noqa: E402
from tools.balance.evaluate import EvalError, EvalSettings, aggregate, run_units, seed_list  # noqa: E402
from tools.balance.space import SearchSpace, load_base_patch, load_param_table, same_value, select_keys  # noqa: E402

FAIL_OBJECTIVE = 1000.0
DEFAULT_BASE_PATCH = os.path.join("apps", "web", "src", "content", "patch.json")


class Context:
    """一次搜索/复评需要的全部静态信息（从配置或运行目录恢复）。"""

    def __init__(self, cfg: dict, table: dict, base_patch: dict, base_vals: dict, human_path: str | None):
        self.cfg = cfg
        self.table = table
        self.base_patch = base_patch
        self.settings = EvalSettings.from_dict(cfg["eval"])
        sp = cfg.get("space") or {}
        self.space = SearchSpace(table, select_keys(table, sp.get("keys")), base_vals, float(sp.get("deadzone", 0.0)))
        self.obj_cfg = obj.merged_objective_config(cfg.get("objective"))
        self.human_path = human_path
        self.human = obj.load_human(human_path)
        self.x0 = self.space.x0()

    def seeds(self, which: str) -> list[int]:
        return seed_list(self.cfg["seeds"][which])

    def objective(self, metrics: dict, x_dec: np.ndarray, baseline_shares) -> dict:
        return obj.compute(metrics, x_dec, self.x0, self.settings, self.obj_cfg, self.human, baseline_shares)


def load_context(run_dir: str) -> Context:
    cfg = read_json(os.path.join(run_dir, "config.used.json"))
    table = read_json(os.path.join(run_dir, "param_table.json"))
    bp = cfg.get("_base_patch") or {"version": 6, "name": "cfg6 默认规则", "params": []}
    base_vals = {str(k): float(v) for k, v in bp.get("params", [])}
    return Context(cfg, table, bp, base_vals, cfg.get("_human"))


def summarize_row(gen: int, idx: int, kind: str, pkey: str, res: dict, metrics: dict | None, n_changed: int,
                  elapsed: float, settings: EvalSettings, error: str = "") -> dict:
    row = {"gen": gen, "idx": idx, "kind": kind, "params_key": pkey, "total": round(res["total"], 6)}
    for k in obj.TERMS:
        row[k] = round(res["terms"].get(k, float("nan")), 6) if res.get("terms") else ""
    row["n_changed"] = n_changed
    for p in PATTERNS:
        row["share_" + p] = round(metrics["overall"]["patterns"][p]["energy_share"], 4) if metrics else ""
    for t in settings.tiers:
        tm = metrics["tiers"][t.name] if metrics else None
        row["k3_" + t.name] = round(tm["kills_3min"]["median"], 2) if tm and "kills_3min" in tm else ""
        row["surv_" + t.name] = round(tm["survival_sec"]["median"], 1) if tm else ""
    row["elapsed_s"] = round(elapsed, 2)
    row["error"] = error
    return row


class Logger:
    def __init__(self, run_dir: str, settings: EvalSettings):
        self.csv_path = os.path.join(run_dir, "log.csv")
        self.jsonl_path = os.path.join(run_dir, "candidates.jsonl")
        self.fields = (["gen", "idx", "kind", "params_key", "total"] + list(obj.TERMS) + ["n_changed"] +
                       ["share_" + p for p in PATTERNS] + ["k3_" + t.name for t in settings.tiers] +
                       ["surv_" + t.name for t in settings.tiers] + ["elapsed_s", "error"])

    def write(self, row: dict, record: dict) -> None:
        new = not os.path.isfile(self.csv_path)
        with open(self.csv_path, "a", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, fieldnames=self.fields)
            if new:
                w.writeheader()
            w.writerow(row)
        with open(self.jsonl_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")

    def load_records(self) -> list[dict]:
        if not os.path.isfile(self.jsonl_path):
            return []
        out = []
        with open(self.jsonl_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    out.append(json.loads(line))
        return out


def evaluate_candidate(ctx: Context, x: np.ndarray, seeds: Sequence[int], baseline_shares, workdir: str) -> dict:
    params = ctx.space.full_params(x)
    x_dec = ctx.space.decoded_x(x)
    t0 = time.time()
    try:
        units = run_units(params, seeds, ctx.settings, group_size=None, workers=1, workdir=workdir)
        metrics = aggregate(units, ctx.settings)
        res = ctx.objective(metrics, x_dec, baseline_shares)
        err = ""
    except EvalError as e:  # 理论上不会发生（硬边界保证配置合法）；发生则给大惩罚并记录
        metrics, err = None, str(e)
        res = {"total": FAIL_OBJECTIVE, "terms": {}, "weighted": {}, "details": {}}
    return {"params": params, "x": [round(float(v), 6) for v in x_dec], "objective": res, "metrics": metrics,
            "error": err, "elapsed": time.time() - t0}


def n_changed(ctx: Context, params: dict) -> int:
    base = ctx.space.base_values()
    by = ctx.space.by_key
    full = {p["key"]: float(p["default"]) for p in ctx.table["params"]}
    full.update({k: float(v) for k, v in params.items()})
    return sum(0 if same_value(by[k], full[k], base[k]) else 1 for k in full)


def top_candidates(records: list[dict], n: int) -> list[dict]:
    seen, out = set(), []
    for r in sorted((r for r in records if r["kind"] == "cma" and not r.get("error")), key=lambda r: r["objective"]["total"]):
        if r["params_key"] in seen:
            continue
        seen.add(r["params_key"])
        out.append(r)
        if len(out) >= n:
            break
    return out


def main(argv: Sequence[str] | None = None) -> int:
    import cma

    ap = argparse.ArgumentParser(description="第二环 CMA-ES 配置搜索")
    ap.add_argument("--config", help="平衡配置 JSON（新运行必填；续跑时读运行目录里的 config.used.json）")
    ap.add_argument("--out", required=True, help="运行目录")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--param-table", help="参数表 JSON（默认现场运行 sim --dump-params）")
    ap.add_argument("--base-patch", default=DEFAULT_BASE_PATCH, help="基线补丁（默认网页内嵌补丁；写 none 表示默认配置）")
    ap.add_argument("--human", help="人类选招占比 JSON（第三环产出；不给或不存在则人类项为 0）")
    ap.add_argument("--generations", type=int)
    ap.add_argument("--popsize", type=int)
    ap.add_argument("--sigma0", type=float)
    ap.add_argument("--seed", type=int)
    ap.add_argument("--threads", type=int, help="danmaku_eval 线程（默认配置值，后台训练时不超过 4）")
    ap.add_argument("--max-minutes", type=float, default=0.0, help="到时在当前代结束后停止（0 = 不限）")
    ap.add_argument("--top", type=int, default=3)
    a = ap.parse_args(argv)
    utf8_stdout()

    run_dir = resolve(a.out)
    os.makedirs(run_dir, exist_ok=True)
    state_path = os.path.join(run_dir, "state.pkl")
    work = os.path.join(run_dir, "tmp")

    if a.resume and os.path.isfile(os.path.join(run_dir, "config.used.json")):
        ctx = load_context(run_dir)
        cfg = ctx.cfg
    else:
        if not a.config:
            ap.error("新运行需要 --config")
        if os.path.isfile(os.path.join(run_dir, "log.csv")) and not a.resume:
            ap.error("运行目录已有 log.csv；续跑请加 --resume，或换一个 --out")
        cfg = read_json(resolve(a.config))
        table = load_param_table(a.param_table)
        bp_path = None if (a.base_patch or "").lower() == "none" else a.base_patch
        base_patch, base_vals = load_base_patch(bp_path)
        cfg["_base_patch"] = {"version": base_patch.get("version", 6), "name": base_patch.get("name", ""),
                              "params": [[k, v] for k, v in base_vals.items()], "path": rel(resolve(bp_path)) if bp_path else None}
        cfg["_human"] = a.human
        cfg["_config_source"] = rel(resolve(a.config))
        ctx = Context(cfg, table, cfg["_base_patch"], base_vals, a.human)
    sc = cfg.setdefault("search", {})
    for k in ("generations", "popsize", "sigma0", "seed"):
        if getattr(a, k) is not None:
            sc[k] = getattr(a, k)
    if a.threads:
        cfg["eval"]["threads"] = a.threads
        ctx.settings.threads = a.threads
    if ctx.settings.threads > 4:
        print("提示：评估线程 %d > 4；后台有训练进程时请用 --threads 4" % ctx.settings.threads)
    cfg["_cma_version"] = cma.__version__
    write_json(os.path.join(run_dir, "config.used.json"), cfg)
    write_json(os.path.join(run_dir, "param_table.json"), ctx.table)
    write_json(os.path.join(run_dir, "space.json"), {"keys": ctx.space.keys, "rows": ctx.space.describe()})

    seeds = ctx.seeds("search")
    log = Logger(run_dir, ctx.settings)
    records = log.load_records()
    cache = {r["params_key"]: r for r in records if not r.get("error")}

    # 基线
    base_path = os.path.join(run_dir, "baseline.json")
    if os.path.isfile(base_path):
        baseline = read_json(base_path)
    else:
        ev = evaluate_candidate(ctx, ctx.x0, seeds, None, work)
        if ev["error"]:
            raise SystemExit("基线评估失败：" + ev["error"])
        shares = ev["objective"]["details"]["ai_overall_shares"]
        # 人类项需要基线 AI 占比：基线自身的人类项按同一公式重算一次
        ev["objective"] = ctx.objective(ev["metrics"], ctx.space.decoded_x(ctx.x0), shares)
        pkey = canonical_params_key(ev["params"])
        baseline = {"params_key": pkey, "params": ev["params"], "x": ev["x"], "objective": ev["objective"],
                    "metrics": ev["metrics"], "baseline_shares": shares, "seeds": seeds,
                    "data_source": "AI virtual players (danmaku_eval), not human data"}
        write_json(base_path, baseline)
        rec = {"gen": -1, "idx": 0, "kind": "baseline", "params_key": pkey, "params": ev["params"], "x": ev["x"],
               "objective": ev["objective"], "metrics": ev["metrics"], "error": ""}
        log.write(summarize_row(-1, 0, "baseline", pkey, ev["objective"], ev["metrics"], 0, ev["elapsed"], ctx.settings), rec)
        print("基线 total=%.4f terms=%s (%.1fs)" % (ev["objective"]["total"],
              {k: round(v, 4) for k, v in ev["objective"]["terms"].items()}, ev["elapsed"]))
    baseline_shares = baseline["baseline_shares"]

    gens = int(sc.get("generations", 10))
    if a.resume and os.path.isfile(state_path):
        with open(state_path, "rb") as f:
            st = pickle.load(f)
        es, gen = st["es"], st["gen"]
        np.random.set_state(st["np_state"])
        es.opts.set({"maxiter": 10 ** 9})  # 代数由 --generations 控制（兼容旧状态文件）
        print("续跑：已完成 %d 代" % gen)
    else:
        opts = {"bounds": [0.0, 1.0], "popsize": int(sc.get("popsize", 12)), "seed": int(sc.get("seed", 1)),
                "verbose": -9, "maxiter": 10 ** 9}
        es = cma.CMAEvolutionStrategy(list(ctx.x0), float(sc.get("sigma0", 0.2)), opts)
        gen = 0

    t_start = time.time()
    while gen < gens and not es.stop():
        xs = es.ask()
        fs = []
        for i, x in enumerate(xs):
            params = ctx.space.full_params(x)
            pkey = canonical_params_key(params)
            if pkey in cache:
                r = cache[pkey]
                f_val = r["objective"]["total"]
                rec = dict(r, gen=gen, idx=i, kind="cma", cached=True)
                log.write(summarize_row(gen, i, "cma", pkey, r["objective"], r["metrics"], n_changed(ctx, params), 0.0,
                                        ctx.settings), rec)
            else:
                ev = evaluate_candidate(ctx, np.asarray(x), seeds, baseline_shares, work)
                f_val = ev["objective"]["total"]
                rec = {"gen": gen, "idx": i, "kind": "cma", "params_key": pkey, "params": ev["params"], "x": ev["x"],
                       "objective": ev["objective"], "metrics": ev["metrics"], "error": ev["error"]}
                log.write(summarize_row(gen, i, "cma", pkey, ev["objective"], ev["metrics"], n_changed(ctx, params),
                                        ev["elapsed"], ctx.settings, ev["error"]), rec)
                if not ev["error"]:
                    cache[pkey] = rec
            fs.append(f_val)
        es.tell(xs, fs)
        gen += 1
        with open(state_path + ".tmp", "wb") as f:
            pickle.dump({"es": es, "gen": gen, "np_state": np.random.get_state()}, f)
        os.replace(state_path + ".tmp", state_path)
        best = min(cache.values(), key=lambda r: r["objective"]["total"])
        print("第 %d 代：本代最好 %.4f，中位 %.4f，累计最好 %.4f（基线 %.4f），sigma %.3f，用时 %.0fs" % (
            gen, min(fs), float(np.median(fs)), best["objective"]["total"], baseline["objective"]["total"],
            es.sigma, time.time() - t_start))
        if a.max_minutes and (time.time() - t_start) / 60.0 >= a.max_minutes:
            print("到达 --max-minutes，停止（可 --resume 续跑）")
            break

    records = log.load_records()
    top = top_candidates(records, a.top)
    write_json(os.path.join(run_dir, "top.json"), {
        "data_source": "AI virtual players (danmaku_eval), not human data",
        "seeds": seeds, "generations_done": gen, "baseline_total": baseline["objective"]["total"],
        "candidates": [{"rank": i + 1, "params_key": r["params_key"], "params": r["params"], "x": r["x"],
                        "objective": r["objective"], "gen": r["gen"], "idx": r["idx"]} for i, r in enumerate(top)],
    })
    for i, r in enumerate(top):
        print("第 %d 名 total=%.4f（第 %d 代 #%d）terms=%s" % (i + 1, r["objective"]["total"], r["gen"], r["idx"],
              {k: round(v, 4) for k, v in r["objective"]["terms"].items()}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
