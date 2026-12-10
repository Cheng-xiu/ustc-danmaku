"""评估：给定参数覆盖 → 调 danmaku_eval 跑“Boss 策略池 × 学生档位池”在成对种子上的对局 → 汇总指标。

数据口径：全部是 AI 虚拟玩家对局（脚本/模型 Boss × 脚本/模型学生），不是真人数据。

- Boss 策略池：每项 `{name, kind: "script"|"model", preset?, tuning?, model?, weight}`。
  脚本强度预设（script/skilled/casual/novice，可加 tuning 覆盖）与 NN 模型文件都可以；
  多项按 weight 加权合并，即“人格/强度预设混合”（danmaku_eval 一次只跑一个 Boss，混合在这里做）。
- 学生档位池：每项 `{name, model: 文件或 null(脚本), mix: 0..1000, weight, target: {…}}`；target 由 objective 使用。
- 成对种子：所有候选用同一组世界种子（公共随机数），差异只来自参数。
- 评估单元：一次 danmaku_eval 调用 = 一个 Boss × 一组种子 × 全部档位。搜索时每个 Boss 一次调用（4 线程）；
  留出复评时每个种子单独一个单元（并行 4 个进程、每个 1 线程），以便按种子做自助法。
- 汇总只用原始计数（接受次数、能量、击倒、拒绝）与逐局记录，因此任意单元子集/重抽样都能精确重算。
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Iterable, Sequence

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance.common import PATTERNS, ROOT, file_sha256, read_json, rel, resolve, utf8_stdout, write_json  # noqa: E402

TICKS_PER_SEC = 60.0
THREE_MIN_TICKS = 10800
REJECT_KEYS = ("no_energy", "busy", "geometry", "no_target")
COUNT_KEYS = ("accepted", "energy_spent", "kills", "hits", "bullets", "attempts") + tuple("rej_" + k for k in REJECT_KEYS)
DEFAULT_EVAL_EXE = os.path.join("build", "train-env", "danmaku_eval.exe")
MAX_THREADS = 4  # 后台有训练进程，评估总线程默认不超过 4


@dataclass
class BossSpec:
    name: str
    kind: str = "script"
    preset: str | None = None
    tuning: dict | None = None
    model: str | None = None
    weight: float = 1.0

    def to_eval(self) -> dict:
        if self.kind == "model":
            if not self.model:
                raise ValueError("Boss %s 是 model 但没给 model 文件" % self.name)
            return {"kind": "model", "model": resolve(self.model)}
        d: dict = {"kind": "script"}
        if self.preset is not None:
            d["preset"] = self.preset
        if self.tuning:
            d["tuning"] = dict(self.tuning)
        return d


@dataclass
class TierSpec:
    name: str
    model: str | None = None
    mix: int = 1000
    weight: float = 1.0
    target: dict = field(default_factory=dict)

    def to_eval(self) -> dict:
        d = {"name": self.name, "model": resolve(self.model) if self.model else None}
        if self.model:
            d["mix"] = int(self.mix)
        return d


@dataclass
class EvalSettings:
    bosses: list[BossSpec]
    tiers: list[TierSpec]
    max_ticks: int = THREE_MIN_TICKS
    perks: bool = True
    students: int = 3
    field: tuple[int, int] = (960, 720)
    threads: int = MAX_THREADS
    eval_exe: str = DEFAULT_EVAL_EXE
    patch_version: int | None = None

    @staticmethod
    def from_dict(d: dict) -> "EvalSettings":
        bosses = [BossSpec(**b) for b in d.get("bosses", [{"name": "skilled", "kind": "script", "preset": "skilled"}])]
        tiers = [TierSpec(**t) for t in d.get("tiers", [{"name": "script", "model": None}])]
        names = [b.name for b in bosses]
        if len(set(names)) != len(names):
            raise ValueError("Boss 策略名重复")
        if len(set(t.name for t in tiers)) != len(tiers):
            raise ValueError("学生档位名重复")
        for b in bosses:
            if b.weight <= 0:
                raise ValueError("Boss 权重必须为正")
        return EvalSettings(
            bosses=bosses, tiers=tiers, max_ticks=int(d.get("max_ticks", THREE_MIN_TICKS)),
            perks=bool(d.get("perks", True)), students=int(d.get("students", 3)),
            field=tuple(d.get("field", (960, 720))), threads=int(d.get("threads", MAX_THREADS)),
            eval_exe=d.get("eval_exe", DEFAULT_EVAL_EXE), patch_version=d.get("patch_version"))

    def describe(self) -> dict:
        """写进证据文件的评估配置（模型给相对路径）。"""
        return {
            "bosses": [{"name": b.name, "kind": b.kind, "preset": b.preset, "tuning": b.tuning,
                        "model": rel(resolve(b.model)) if b.model else None, "weight": b.weight} for b in self.bosses],
            "tiers": [{"name": t.name, "model": rel(resolve(t.model)) if t.model else None,
                       "mix": t.mix if t.model else 0, "weight": t.weight, "target": t.target} for t in self.tiers],
            "max_ticks": self.max_ticks, "perks": self.perks, "students": self.students, "field": list(self.field),
            "threads": self.threads, "eval_exe": rel(resolve(self.eval_exe)),
            "eval_exe_sha256": file_sha256(resolve(self.eval_exe)) if os.path.isfile(resolve(self.eval_exe)) else None,
            "model_sha256": {rel(resolve(m)): file_sha256(resolve(m)) for m in
                             [b.model for b in self.bosses if b.model] + [t.model for t in self.tiers if t.model]
                             if os.path.isfile(resolve(m))},
        }


def seed_list(spec) -> list[int]:
    """种子：列表，或 {"first": a, "count": n}。"""
    if isinstance(spec, dict):
        return [int(spec["first"]) + i for i in range(int(spec["count"]))]
    return [int(s) for s in spec]


def _raw_tier(t: dict) -> dict:
    m = t["metrics"]
    pats = {}
    for p in PATTERNS:
        pm = m["patterns"][p]
        c = {k: float(pm[k]) for k in ("accepted", "energy_spent", "kills", "hits", "bullets", "attempts")}
        for rk in REJECT_KEYS:
            c["rej_" + rk] = float(pm["rejected"][rk])
        pats[p] = c
    games = [{"seed": int(g["seed"]), "ticks": int(g["ticks"]), "kills": int(g["kills"]),
              "boss_dead": bool(g["boss_dead"]), "boss_hits_taken": int(g["boss_hits_taken"]),
              "perk_picks": int(g.get("perk_picks", 0)), "accepted": [int(v) for v in g["accepted"]]}
             for g in t["games"]]
    total_ticks = sum(g["ticks"] for g in games)
    return {"patterns": pats, "games": games, "idle_ticks": float(m["energy_full_idle_ratio"]) * total_ticks,
            "config_hash": t.get("config_hash"), "student_model_hash": t.get("student_model_hash")}


class EvalError(RuntimeError):
    pass


_tmp_lock = threading.Lock()


def build_eval_input(params: dict, boss: BossSpec, seeds: Sequence[int], settings: EvalSettings, threads: int) -> dict:
    """danmaku_eval 的输入 JSON（参数覆盖、Boss、档位、种子、截断与线程）。"""
    inp = {
        "params": {k: v for k, v in params.items()},
        "boss": boss.to_eval(),
        "student_tiers": [t.to_eval() for t in settings.tiers],
        "seeds": [int(s) for s in seeds],
        "max_ticks": settings.max_ticks,
        "perks": settings.perks,
        "students": settings.students,
        "field": list(settings.field),
        "threads": int(threads),
    }
    if settings.patch_version is not None:
        inp["patch_version"] = int(settings.patch_version)
    return inp


def call_danmaku_eval(inp: dict, eval_exe: str, workdir: str | None = None) -> dict:
    """把输入写进临时文件、调用 danmaku_eval、读回完整输出 JSON（不做任何汇总）。"""
    exe = resolve(eval_exe)
    if workdir:
        os.makedirs(workdir, exist_ok=True)
    with _tmp_lock:
        td = tempfile.mkdtemp(prefix="bal_", dir=workdir)
    ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
    try:
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f)
        r = subprocess.run([exe, ip, "-o", op], capture_output=True, text=True, cwd=ROOT)
        if r.returncode != 0:
            raise EvalError("danmaku_eval 退出码 %d：%s" % (r.returncode, r.stderr.strip()[:500]))
        res = read_json(op)
    finally:
        for p in (ip, op):
            try:
                os.remove(p)
            except OSError:
                pass
        try:
            os.rmdir(td)
        except OSError:
            pass
    return res


def run_eval_call(params: dict, boss: BossSpec, seeds: Sequence[int], settings: EvalSettings,
                  threads: int, workdir: str | None = None) -> dict:
    """一次 danmaku_eval 调用 → 一个评估单元 {boss, weight, seeds, tiers:{name: raw}, setup}。"""
    res = call_danmaku_eval(build_eval_input(params, boss, seeds, settings, threads), settings.eval_exe, workdir)
    tiers = {t["name"]: _raw_tier(t) for t in res["tiers"]}
    return {"boss": boss.name, "weight": boss.weight, "seeds": [int(s) for s in seeds], "tiers": tiers,
            "setup": res.get("setup", {}), "data_source": res.get("data_source")}


def run_units(params: dict, seeds: Sequence[int], settings: EvalSettings, group_size: int | None = None,
              workers: int = 1, workdir: str | None = None) -> list[dict]:
    """按 Boss × 种子组切成单元并行运行。总线程 = workers × 每进程线程 ≤ settings.threads。"""
    seeds = list(seeds)
    gs = len(seeds) if not group_size else int(group_size)
    groups = [seeds[i:i + gs] for i in range(0, len(seeds), gs)]
    workers = max(1, min(int(workers), int(settings.threads)))
    per = max(1, int(settings.threads) // workers)
    jobs = [(b, g) for b in settings.bosses for g in groups]
    if workers == 1:
        return [run_eval_call(params, b, g, settings, per, workdir) for b, g in jobs]
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(run_eval_call, params, b, g, settings, per, workdir) for b, g in jobs]
        return [f.result() for f in futs]


def weighted_quantile(values: Sequence[float], weights: Sequence[float], q: float) -> float:
    v = np.asarray(values, dtype=float)
    w = np.asarray(weights, dtype=float)
    if v.size == 0 or w.sum() <= 0:
        return float("nan")
    # 频数权重的逆分布函数（恰好落在台阶上时取相邻两值的平均，即 Hyndman–Fan 第 2 型）：
    # 权重为 2 的一局与两局权重为 1 的相同对局结果完全一样，自助法的“重抽样次数”因此可以直接当权重用。
    order = np.argsort(v, kind="mergesort")
    v, w = v[order], w[order]
    cw = np.cumsum(w)
    target = q * cw[-1]
    eps = 1e-9 * cw[-1]
    i = int(np.searchsorted(cw, target - eps, side="left"))
    i = min(i, v.size - 1)
    if abs(cw[i] - target) <= eps and i + 1 < v.size:
        return float(0.5 * (v[i] + v[i + 1]))
    return float(v[i])


def _tier_metrics(pat_counts: dict, games: list[tuple[dict, float]], idle_ticks: float, max_ticks: int) -> dict:
    tot_acc = sum(pat_counts[p]["accepted"] for p in PATTERNS)
    tot_en = sum(pat_counts[p]["energy_spent"] for p in PATTERNS)
    tot_att = sum(pat_counts[p]["attempts"] for p in PATTERNS)
    tot_rej = sum(pat_counts[p]["rej_" + k] for p in PATTERNS for k in REJECT_KEYS)
    patterns = {}
    for p in PATTERNS:
        c = pat_counts[p]
        rej = sum(c["rej_" + k] for k in REJECT_KEYS)
        patterns[p] = {
            "accepted": c["accepted"], "energy_spent": c["energy_spent"], "kills": c["kills"], "hits": c["hits"],
            "attempts": c["attempts"],
            "use_share": c["accepted"] / tot_acc if tot_acc > 0 else 0.0,
            "energy_share": c["energy_spent"] / tot_en if tot_en > 0 else 0.0,
            "kills_per_100_energy": 100.0 * c["kills"] / c["energy_spent"] if c["energy_spent"] > 0 else 0.0,
            "reject_rate": rej / c["attempts"] if c["attempts"] > 0 else 0.0,
            "reject_by_reason": {k: (c["rej_" + k] / c["attempts"] if c["attempts"] > 0 else 0.0) for k in REJECT_KEYS},
        }
    gw = np.array([w for _, w in games], dtype=float)
    ticks = np.array([g["ticks"] for g, _ in games], dtype=float)
    kills = np.array([g["kills"] for g, _ in games], dtype=float)
    dead = np.array([1.0 if g["boss_dead"] else 0.0 for g, _ in games])
    hits = np.array([g["boss_hits_taken"] for g, _ in games], dtype=float)
    W = gw.sum()
    surv = ticks / TICKS_PER_SEC
    out = {
        "games": float(W),
        "boss_dead_rate": float((dead * gw).sum() / W) if W > 0 else 0.0,
        "survival_sec": {
            "median": weighted_quantile(surv, gw, 0.5), "p25": weighted_quantile(surv, gw, 0.25),
            "p75": weighted_quantile(surv, gw, 0.75), "mean": float((surv * gw).sum() / W) if W > 0 else 0.0,
            "censored_at": max_ticks / TICKS_PER_SEC,
        },
        "kills_per_min": float((kills * gw).sum() / max((ticks * gw).sum(), 1.0) * TICKS_PER_SEC * 60.0),
        "boss_hits_taken_mean": float((hits * gw).sum() / W) if W > 0 else 0.0,
        "energy_spent_total": tot_en,
        "kills_per_100_energy": 100.0 * sum(pat_counts[p]["kills"] for p in PATTERNS) / tot_en if tot_en > 0 else 0.0,
        "reject_rate": tot_rej / tot_att if tot_att > 0 else 0.0,
        "energy_full_idle_ratio": idle_ticks / max((ticks * gw).sum(), 1.0),
        "patterns": patterns,
    }
    if max_ticks == THREE_MIN_TICKS:
        # max_ticks 正好 3 分钟时，每局击倒数就是“三分钟击倒数”（Boss 提前死亡的局按死亡前的击倒数计）
        out["kills_3min"] = {"median": weighted_quantile(kills, gw, 0.5), "mean": float((kills * gw).sum() / W) if W > 0 else 0.0,
                             "p25": weighted_quantile(kills, gw, 0.25), "p75": weighted_quantile(kills, gw, 0.75)}
    return out


def aggregate(units: Sequence[dict], settings: EvalSettings, multiplicity: Sequence[float] | None = None) -> dict:
    """把评估单元合成指标。multiplicity[i] 是第 i 个单元的重抽样次数（自助法用；默认全 1）。
    同一档位内：计数按 Boss 权重 × 次数相加；逐局分布按同样权重求加权分位数。
    overall：各档位指标按档位 weight 加权平均（份额、效率、拒绝率），另给合并计数下的份额。"""
    if multiplicity is None:
        multiplicity = [1.0] * len(units)
    bw_total = {}
    for b in settings.bosses:
        bw_total[b.name] = b.weight
    norm = sum(bw_total.values())
    tiers_out = {}
    for t in settings.tiers:
        counts = {p: {k: 0.0 for k in COUNT_KEYS} for p in PATTERNS}
        games: list[tuple[dict, float]] = []
        idle = 0.0
        for u, m in zip(units, multiplicity):
            if m == 0:
                continue
            raw = u["tiers"][t.name]
            w = float(m) * u["weight"] / norm
            for p in PATTERNS:
                for k in COUNT_KEYS:
                    counts[p][k] += w * raw["patterns"][p][k]
            games.extend((g, w) for g in raw["games"])
            idle += w * raw["idle_ticks"]
        tiers_out[t.name] = _tier_metrics(counts, games, idle, settings.max_ticks)
    tw = np.array([t.weight for t in settings.tiers], dtype=float)
    tw = tw / tw.sum()
    overall = {"patterns": {}}
    for p in PATTERNS:
        overall["patterns"][p] = {
            k: float(sum(w * tiers_out[t.name]["patterns"][p][k] for w, t in zip(tw, settings.tiers)))
            for k in ("use_share", "energy_share", "kills_per_100_energy", "reject_rate")
        }
    for k in ("boss_dead_rate", "kills_per_min", "reject_rate", "kills_per_100_energy", "energy_full_idle_ratio"):
        overall[k] = float(sum(w * tiers_out[t.name][k] for w, t in zip(tw, settings.tiers)))
    return {"tiers": tiers_out, "overall": overall}


def evaluate(params: dict, seeds: Sequence[int], settings: EvalSettings, group_size: int | None = None,
             workers: int = 1, workdir: str | None = None) -> tuple[dict, list[dict]]:
    units = run_units(params, seeds, settings, group_size, workers, workdir)
    return aggregate(units, settings), units


def format_metrics(metrics: dict) -> str:
    """简短文字摘要（打印用）。"""
    lines = []
    for name, m in metrics["tiers"].items():
        sh = " ".join("%s %.0f%%" % (p[:2], 100 * m["patterns"][p]["energy_share"]) for p in PATTERNS)
        ef = " ".join("%.2f" % m["patterns"][p]["kills_per_100_energy"] for p in PATTERNS)
        k3 = m.get("kills_3min", {}).get("median")
        lines.append("[%s] 局=%g 能量占比 %s | 每百能量击倒 %s | 存活中位 %.0fs | 3分钟击倒中位 %s | Boss死亡率 %.2f | 拒绝率 %.3f" % (
            name, m["games"], sh, ef, m["survival_sec"]["median"], "%.1f" % k3 if k3 is not None else "-",
            m["boss_dead_rate"], m["reject_rate"]))
    return "\n".join(lines)


def load_params(path: str) -> dict:
    """参数 JSON：{键: 值}，或补丁 {version, params:[[键,值]…]}（例如 patch_v7.json）。"""
    pj = read_json(resolve(path))
    return {k: v for k, v in pj["params"]} if isinstance(pj, dict) and "params" in pj else dict(pj)


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="用 danmaku_eval 评估一组参数（AI 虚拟玩家对局）")
    ap.add_argument("--config", required=True, help="平衡配置 JSON（含 eval 段）")
    ap.add_argument("--params", help="参数 JSON：{键: 值} 或补丁 {params:[[键,值]…]}；不给 = 默认配置")
    ap.add_argument("--seeds", choices=("search", "holdout"), default="search")
    ap.add_argument("--threads", type=int, default=None, help="总线程（默认取配置，且不超过 4）")
    ap.add_argument("--out", help="把指标写到这个 JSON")
    a = ap.parse_args(argv)
    utf8_stdout()
    cfg = read_json(resolve(a.config))
    settings = EvalSettings.from_dict(cfg["eval"])
    if a.threads:
        settings.threads = a.threads
    params = load_params(a.params) if a.params else {}
    seeds = seed_list(cfg["seeds"][a.seeds])
    metrics, _ = evaluate(params, seeds, settings)
    print(format_metrics(metrics))
    if a.out:
        write_json(a.out, {"data_source": "AI virtual players (danmaku_eval), not human data",
                           "params": params, "seeds": seeds, "eval": settings.describe(), "metrics": metrics})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
