"""自适应迭代的真实步骤实现（iterate.py 通过 Steps 接口调用；测试用假实现替换）。

* adapt     ：Boss 从上一轮检查点热启动，在 P_k 下续训（tools/train/scripts/launch.py 后台启动，轮询日志直到 summary.json）；
              第 1 轮可用 reuse_boss_run 直接复用已有的训练运行（等它结束后取最终模型）；adapt.enabled=false（冒烟）时跳过训练。
* evaluate ：danmaku_eval（部署路径）在 P_k 下评估 适应后 NN Boss / skilled / casual × 学生档位；
              另可选训练环境路径（参数随机化 0.25，NN 对 NN 带分散）作稳健性对照，报告有效不同局数。
* search   ：只通过命令行调用 tools.balance.search；信赖域通过“收窄后的参数表”实现（--param-table），不改 search.py。
* holdout  ：命令行调用 tools.balance.holdout（成对自助法），把结果规整成 {label, significant, point_delta, ci95}。
* make_patch：命令行调用 tools.balance.make_patch，并再核对补丁相对 P_k 没有越出信赖域。
数据口径：AI 虚拟玩家对局，不是真人数据。
"""
from __future__ import annotations

import copy
import functools
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from typing import Callable, Sequence

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance import objective as obj  # noqa: E402
from tools.balance.common import PATTERNS, ROOT, read_json, rel, resolve, write_json  # noqa: E402
from tools.balance.evaluate import EvalSettings, aggregate, run_units, seed_list  # noqa: E402
from tools.balance.iterate import (Patch, RoundCtx, Shipper, Steps, file_hashes, narrow_table,  # noqa: E402
                                   trust_violations)
from tools.balance.space import load_param_table, select_keys  # noqa: E402

PY = sys.executable
TOKEN_FILE = os.path.join(os.path.expanduser("~"), ".danmaku", "admin_token")


# ───────────────────────── 训练进程与等待 ─────────────────────────

def pid_alive(pid: int, name_hint: str = "python") -> bool:
    """进程是否存活，且映像名含 name_hint（训练由 python 启动）；PID 被其它程序复用时返回 False。
    Windows 用 tasklist /FO CSV 取映像名，其它平台用 /proc/<pid>/cmdline（没有 /proc 时退回 kill 0）。
    仍可能被另一个 python 进程复用 PID 误判，所以 wait_for_training 另有 train.log 停滞检测兜底。"""
    if not pid:
        return False
    if os.name == "nt":
        r = subprocess.run(["tasklist", "/FI", "PID eq %d" % pid, "/FO", "CSV", "/NH"], capture_output=True, text=True)
        for line in r.stdout.splitlines():
            cols = [c.strip().strip('"') for c in line.split('","')]
            if len(cols) >= 2 and cols[1].strip('"') == str(pid):
                return name_hint.lower() in cols[0].strip('"').lower()
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            return name_hint.lower().encode() in f.read().lower()
    except OSError:
        return True


def prune_checkpoints(out_dir: str, keep_files: Sequence[str] = (), keep_newest: int = 2) -> list[str]:
    """适应训练完成后清理自己的 ckpt/*.pt：保留 keep_files（本轮采用的检查点）、last.pt 和编号最大的 keep_newest 个。
    只用于迭代器自己创建的 boss-adapt-* 运行目录，绝不用于复用的外部运行。返回被删文件名。"""
    ck = os.path.join(resolve(out_dir), "ckpt")
    if not os.path.isdir(ck):
        return []
    keep = {os.path.basename(k) for k in keep_files if k} | {"last.pt"}
    numbered = sorted((f for f in os.listdir(ck) if re.fullmatch(r"ckpt_\d+\.pt", f)))
    keep |= set(numbered[-max(0, keep_newest):] if keep_newest > 0 else [])
    removed = []
    for f in numbered:
        if f not in keep:
            os.remove(os.path.join(ck, f))
            removed.append(f)
    return removed


def check_free_disk(min_free_gb: float, path: str = ROOT) -> float:
    """剩余磁盘空间（GB）低于阈值就中止，避免训练写满盘。"""
    free = shutil.disk_usage(path).free / 1e9
    if min_free_gb > 0 and free < min_free_gb:
        raise RuntimeError("磁盘剩余 %.1f GB 低于阈值 %.1f GB，中止适应训练" % (free, min_free_gb))
    return free


def wait_for_training(out_dir: str, poll_sec: float = 120.0, timeout_s: float = 12 * 3600.0,
                      sleep: Callable[[float], None] = time.sleep, alive: Callable[[int], bool] = pid_alive,
                      relaunch: Callable[[], None] | None = None, max_restarts: int = 0,
                      log: Callable[[str], None] = print, clock: Callable[[], float] = time.time,
                      stall_s: float = 0.0, log_mtime: Callable[[str], float | None] | None = None) -> dict:
    """轮询训练运行目录直到 summary.json 出现（训练正常结束的标志）。
    进程已死而没有 summary.json：在 max_restarts 次数内调用 relaunch()（--resume 续训），否则抛错。"""
    out = resolve(out_dir)
    t0, restarts, last_note = clock(), 0, 0.0
    mt = log_mtime or _log_mtime
    while True:
        if os.path.isfile(os.path.join(out, "summary.json")):
            return read_json(os.path.join(out, "summary.json"))
        if stall_s > 0:  # train.log 长时间没有写入：进程即使“存活”也视为卡死/PID 被复用
            m = mt(out)
            if m is not None and clock() - m > stall_s:
                raise RuntimeError("训练 %s 的 train.log 已 %.1f 小时没有更新（卡死或 PID 被复用？）" % (
                    out_dir, (clock() - m) / 3600.0))
        lp = os.path.join(out, "launch.json")
        pid = read_json(lp).get("pid") if os.path.isfile(lp) else None
        if pid is not None and not alive(int(pid)):
            if os.path.isfile(os.path.join(out, "summary.json")):  # 进程刚好在两次检查之间结束
                continue
            if relaunch is not None and restarts < max_restarts:
                restarts += 1
                log("训练进程 %s 已退出但没有 summary.json，第 %d 次 --resume 续训" % (pid, restarts))
                relaunch()
                continue
            raise RuntimeError("训练进程 %s 已退出且没有 summary.json（%s）" % (pid, out_dir))
        if clock() - t0 > timeout_s:
            raise TimeoutError("等待训练 %s 超过 %.1f 小时" % (out_dir, timeout_s / 3600.0))
        if clock() - last_note >= 600:
            last_note = clock()
            log("等待训练 %s …（最近日志：%s）" % (out_dir, _last_log_line(out)))
        sleep(poll_sec)


def _log_mtime(out: str) -> float | None:
    try:
        return os.path.getmtime(os.path.join(out, "train.log"))
    except OSError:
        return None


def _last_log_line(out: str) -> str:
    p = os.path.join(out, "train.log")
    try:
        with open(p, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 600))
            lines = f.read().decode("utf-8", "replace").strip().splitlines()
        return lines[-1][:160] if lines else ""
    except OSError:
        return ""


def harvest_boss(out_dir: str) -> dict:
    """取训练运行里编号最大的 Boss 模型与对应检查点（热启动下一轮用 .pt）。"""
    out = resolve(out_dir)
    best, n = None, -1
    for f in os.listdir(os.path.join(out, "models")):
        m = re.fullmatch(r"boss_(\d+)\.udnn", f)
        if m and int(m.group(1)) > n:
            n, best = int(m.group(1)), f
    if best is None:
        raise RuntimeError("%s/models 里没有 boss_*.udnn" % out_dir)
    pt = os.path.join(out, "ckpt", "ckpt_%05d.pt" % n)
    if not os.path.isfile(pt):
        pt = os.path.join(out, "ckpt", "last.pt")
    udnn = os.path.join(out, "models", best)
    return dict({"udnn": rel(udnn), "pt": rel(pt) if os.path.isfile(pt) else None, "update": n, "out_dir": rel(out)},
                **file_hashes(udnn))


def _sha256_file(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def expand_sources(patterns: list[str]) -> list[str]:
    seen, out = set(), []
    for pat in patterns:
        for f in sorted(glob.glob(resolve(pat))):
            h = _sha256_file(f)
            if h not in seen:
                seen.add(h)
                out.append(f)
    return out


def make_adapt_config(template: dict, name: str, out_dir: str, init_pt: str, steps: int, params: dict,
                      league_files: list[str], seed: int) -> dict:
    """由模板生成本轮训练配置：热启动（--init-from）、补丁参数（env_args.params）、对手池目录、总步数。
    总步数是“本次续训的步数”：--init-from 不恢复更新号，从 0 开始计数。"""
    c = copy.deepcopy(template)
    c["name"] = name
    c["out_dir"] = out_dir
    c["ppo"]["init_from"] = init_pt
    c["ppo"]["total_steps"] = int(steps)
    c["ppo"]["seed"] = seed
    c["ppo"]["league_dir"] = out_dir.replace("\\", "/") + "/league"
    c["env_args"]["params"] = {k: v for k, v in params.items()}
    c["league"] = {"dir": c["ppo"]["league_dir"],
                   "members": {os.path.basename(f): _sha256_file(f) for f in league_files}}
    c.pop("league_sources", None)
    return c


# ───────────────────────── 评估辅助 ─────────────────────────

def distinct_signature_count(games: list[dict]) -> int:
    """按每局结果签名去重的局数（NN 对 NN 确定性对局的有效样本量）。"""
    return len({(g["ticks"], g["kills"], g["boss_dead"], g["boss_hits_taken"], g.get("perk_picks", 0),
                 tuple(g.get("accepted", ()))) for g in games})


def compact_report(metrics: dict, tiers: list[dict]) -> dict:
    """写进 eval.json / summary.json 的紧凑报告：每档位四招能量占比、次数占比、每百能量击倒，及难度指标。"""
    out = {}
    for t in tiers:
        tm = metrics["tiers"][t["name"]]
        out[t["name"]] = {
            "energy_share": {p: tm["patterns"][p]["energy_share"] for p in PATTERNS},
            "use_share": {p: tm["patterns"][p]["use_share"] for p in PATTERNS},
            "kills_per_100_energy": {p: tm["patterns"][p]["kills_per_100_energy"] for p in PATTERNS},
            "kills_per_min": tm["kills_per_min"], "survival_median_sec": tm["survival_sec"]["median"],
            "boss_dead_rate": tm["boss_dead_rate"], "games": tm["games"],
            "kills_3min_median": tm.get("kills_3min", {}).get("median")}
    return out


def env_rand_eval(params: dict, boss_udnn: str, student_models: dict, seeds: list[int], randomize: float,
                  threads: int, max_ticks: int = 10800) -> dict:
    """训练环境路径：学生模型 × NN Boss，参数随机化 randomize（NN 对 NN 才有分散）。返回 {档位: 汇总}。
    与 tools/train/scripts/eval_boss_final.py 的 env_cell 同口径（能量占比 = 各局占比的均值），但多了补丁 params。"""
    import numpy as np
    from tools.train import danmaku_vec
    from tools.train.scripts import eval_student as es
    from tools.train.scripts import eval_tiers as et
    out = {}
    for tier, mpath in student_models.items():
        policy = et.make_policy(resolve(mpath), None)
        orig = es.DanmakuVecEnv
        es.DanmakuVecEnv = functools.partial(danmaku_vec.DanmakuVecEnv, opponent=resolve(boss_udnn), params=params)
        try:
            res, games = es.eval_env_path(policy, seeds, randomize, max_ticks, True, threads)
        finally:
            es.DanmakuVecEnv = orig
        use = [sum(g["use_" + p] for g in games) for p in PATTERNS]
        en = [float(np.mean([g["energy_" + p] for g in games])) for p in PATTERNS]
        ua, ee = sum(use), sum(en)
        ticks = sum(g["ticks"] for g in games)
        out[tier] = {
            "games": len(games), "distinct_games": et.distinct_games(games), "randomize": randomize,
            "kills_per_min": float(sum(g["kills"] for g in games) / (ticks / 3600.0)),
            "boss_dead": int(sum(g["boss_dead"] for g in games)),
            "use_share": {p: (u / ua if ua else 0.0) for p, u in zip(PATTERNS, use)},
            "energy_share": {p: (e / ee if ee else 0.0) for p, e in zip(PATTERNS, en)},
            "note": "训练环境路径；能量占比为各局占比的均值再归一化"}
    return out


# ───────────────────────── 真实步骤 ─────────────────────────


def _pairs_to_floats(items) -> dict:
    return {str(k): float(v) for k, v in (items.items() if isinstance(items, dict) else (items or []))}


def used_env_params(env_args: dict) -> dict:
    """训练环境实际生效的补丁参数：env_args.patch 指向的补丁文件在前，env_args.params 在后，同键以后者为准
    （与 tools/train/danmaku_vec.py 的 merge_params 同一语义）。patch 文件不存在时按空处理。"""
    out: dict = {}
    pf = env_args.get("patch")
    if isinstance(pf, str) and pf:
        path = resolve(pf)
        if os.path.isfile(path):
            out.update(_pairs_to_floats(read_json(path).get("params")))
    elif isinstance(pf, dict):
        out.update(_pairs_to_floats(pf.get("params")))
    out.update(_pairs_to_floats(env_args.get("params")))
    return out


def upgrade_cached_table(cached: dict, path: str) -> dict:
    """续跑旧运行时，运行目录里的 param_table.json 可能是旧构建的（例如 62 键，不含 econ.*）。
    参数表只追加不重排：若缓存表逐项等于当前 sim 参数表的前缀，就换成当前表并写回（新键默认 0，
    不改变旧键语义）；若前缀不一致则报错，不静默混用两份表。当前 sim 不可用时照旧使用缓存表。"""
    try:
        current = load_param_table(None)
    except Exception as exc:  # noqa: BLE001 - sim 不可用时只能用缓存
        print("提示：无法读取当前 sim 参数表（%s），沿用缓存 %s" % (exc, path))
        return cached
    old_params, new_params = cached.get("params", []), current.get("params", [])
    if len(old_params) == len(new_params) and old_params == new_params:
        return cached
    if len(old_params) < len(new_params) and new_params[:len(old_params)] == old_params:
        print("提示：缓存参数表 %d 键是当前参数表 %d 键的前缀，升级并写回 %s"
              % (len(old_params), len(new_params), path))
        write_json(path, current)
        return current
    raise RuntimeError("缓存参数表 %s 与当前 sim 参数表不一致（不是前缀关系），请换新运行目录" % path)


class RealSteps(Steps):
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.base = read_json(resolve(cfg["base_config"]))
        self._table: dict | None = None

    # --- 公共 ---
    def _param_table(self, ctx: RoundCtx) -> dict:
        if self._table is None:
            p = os.path.join(ctx.out_dir, "param_table.json")
            if os.path.isfile(p):
                self._table = upgrade_cached_table(read_json(p), p)
            else:
                self._table = load_param_table(None)
                write_json(p, self._table)
        return self._table

    def _run(self, args: list[str], what: str, env: dict | None = None) -> None:
        r = subprocess.run(args, cwd=ROOT, env=env)
        if r.returncode != 0:
            raise RuntimeError("%s 失败（退出码 %d）：%s" % (what, r.returncode, " ".join(args[:6])))

    # --- 1 适应 ---
    def adapt(self, ctx: RoundCtx) -> dict:
        cfg, k = self.cfg, ctx.k
        ac = cfg["adapt"]
        prev, patch = ctx.extra["previous_boss"], ctx.extra["patch"]
        reuse = cfg.get("reuse_boss_run") if k == 1 else None
        if reuse:
            ctx.log("第 1 轮复用已有训练运行 %s，等它结束" % reuse)
            self._check_reuse_params(reuse, patch, ctx)
            wait_for_training(reuse, ac["poll_sec"], ac["timeout_hours"] * 3600.0, log=ctx.log)
            return dict(harvest_boss(reuse), source="reused:" + reuse)
        if not ac.get("enabled", True):
            return dict({k2: prev.get(k2) for k2 in ("udnn", "pt", "update", "out_dir", "sha256", "fnv1a")},
                        source="skipped（未训练，沿用上一轮 Boss）")
        if not prev.get("pt"):
            raise RuntimeError("热启动需要上一轮 Boss 的 .pt 检查点（initial_boss.pt）")
        name = "boss-adapt-%s-r%02d" % (cfg["name"], k)
        out_dir = "tools/train/runs/" + name
        out_abs = resolve(out_dir)

        def launch(resume: bool) -> None:
            args = [PY, os.path.join(ROOT, "tools", "train", "scripts", "launch.py"), cfg_path]
            if resume:
                args.append("--resume")
            self._run(args, "启动训练")

        cfg_path = os.path.join(ctx.dir, "boss-adapt.config.json")
        if not os.path.isfile(os.path.join(out_abs, "summary.json")):
            if not os.path.isfile(cfg_path):
                tpl = read_json(resolve(ac["template"]))
                files = expand_sources(tpl.get("league_sources", []))
                os.makedirs(os.path.join(out_abs, "league"), exist_ok=True)
                for f in files:
                    shutil.copy2(f, os.path.join(out_abs, "league", os.path.basename(f)))
                write_json(cfg_path, make_adapt_config(tpl, name, out_dir, prev["pt"], ac["steps"], patch.values(), files,
                                                       seed=100 + k))
            lp = os.path.join(out_abs, "launch.json")
            started = os.path.isfile(lp)
            if not started:
                check_free_disk(float(ac.get("min_free_gb", 0.0)))
                ctx.log("启动适应训练 %s（%d 步，热启动 %s）" % (name, ac["steps"], prev["pt"]))
                launch(False)
            elif not pid_alive(int(read_json(lp).get("pid", 0))):
                ctx.log("发现训练 %s 的进程已不在且无 summary.json：--resume 续训" % name)
                launch(True)
            else:
                ctx.log("训练 %s 仍在运行，直接等待（不重复启动）" % name)
        wait_for_training(out_dir, ac["poll_sec"], ac["timeout_hours"] * 3600.0, relaunch=lambda: launch(True),
                          max_restarts=int(ac.get("max_restarts", 2)), log=ctx.log,
                          stall_s=float(ac.get("stall_hours", 0.0)) * 3600.0)
        res = harvest_boss(out_dir)
        if int(ac.get("keep_ckpts", 2)) >= 0:  # 检查点轮换：只留本轮采用的、last.pt 与最新几个
            gone = prune_checkpoints(out_dir, [res.get("pt")], int(ac.get("keep_ckpts", 2)))
            ctx.log("清理适应训练检查点：删除 %d 个，保留 %s" % (len(gone), res.get("pt")))
        return dict(res, source="trained:" + name)

    def _check_reuse_params(self, run: str, patch: Patch, ctx: RoundCtx) -> None:
        p = os.path.join(resolve(run), "config.used.json")
        if not os.path.isfile(p):
            return
        got = used_env_params(read_json(p).get("env_args") or {})
        if got != patch.values():
            ctx.log("警告：复用的训练运行 %s 的有效补丁参数（env_args.patch 文件 + params，共 %d 项）与 P_%d（%d 项）不一致，请核对" % (
                run, len(got), ctx.k, len(patch.params)))

    # --- 2 评估 ---
    def evaluate(self, ctx: RoundCtx, patch: Patch, boss: dict) -> dict:
        ev = self.cfg["eval"]
        pw = ev["pool_weights"]
        eb = self.base["eval"]
        d = dict(eb)
        d["bosses"] = [{"name": "nn", "kind": "model", "model": boss["udnn"], "weight": pw["nn"]},
                       {"name": "skilled", "kind": "script", "preset": "skilled", "weight": pw["skilled"]},
                       {"name": "casual", "kind": "script", "preset": "casual", "weight": pw["casual"]}]
        d["threads"] = int(ev["threads"])
        settings = EvalSettings.from_dict(d)
        seeds = seed_list(ev["seeds"])
        params = patch.values()
        units = run_units(params, seeds, settings, group_size=None, workers=1,
                          workdir=os.path.join(ctx.dir, "tmp"))
        pool = aggregate(units, settings)
        per = {}
        for b in settings.bosses:
            s1 = EvalSettings.from_dict(dict(d, bosses=[{"name": b.name, "kind": b.kind, "preset": b.preset,
                                                         "model": b.model, "weight": b.weight}]))
            per[b.name] = aggregate([u for u in units if u["boss"] == b.name], s1)
        nn_units = [u for u in units if u["boss"] == "nn"]
        distinct = {t.name: distinct_signature_count([g for u in nn_units for g in u["tiers"][t.name]["games"]])
                    for t in settings.tiers}
        res = {"data_source": "AI virtual players (danmaku_eval), not human data", "seeds": seeds,
               "eval_setup": settings.describe(), "nn": per["nn"], "pool": pool, "skilled": per["skilled"],
               "casual": per["casual"], "distinct_games": {"nn_by_tier": distinct, "games_per_tier": len(seeds),
                                                           "note": "danmaku_eval 对 NN 对 NN 是确定的，分散只来自世界种子与强化抽签"},
               "report": {"nn": compact_report(per["nn"], ctx.tiers), "skilled": compact_report(per["skilled"], ctx.tiers),
                          "casual": compact_report(per["casual"], ctx.tiers)}}
        er = ev.get("env_rand") or {}
        if er.get("enabled"):
            mods = {t["name"]: t["model"] for t in eb["tiers"] if t.get("model") and t["name"] in er.get("tiers", [])}
            res["env_rand"] = env_rand_eval(params, boss["udnn"], mods, seed_list({"first": ev["seeds"]["first"],
                                            "count": er["count"]}), float(er["randomize"]), min(int(ev["threads"]), 4))
        return res

    # --- 4 搜索 ---
    def search(self, ctx: RoundCtx, patch: Patch, pool: list[dict]) -> dict:
        sc, k = self.cfg["search"], ctx.k
        table = self._param_table(ctx)
        keys = select_keys(table, (self.base.get("space") or {}).get("keys"))
        start = ctx.extra.get("start_patch")
        cum = sc.get("cumulative_trust")
        narrowed, ratio = narrow_table(table, keys, patch.values(), sc["trust_region"],
                                       start.values() if (start is not None and cum) else None,
                                       float(cum) if cum else None)
        npath = os.path.join(ctx.dir, "param_table.narrow.json")
        write_json(npath, narrowed)
        scfg = copy.deepcopy(self.base)
        scfg["eval"]["bosses"] = pool
        scfg["eval"]["threads"] = int(sc["threads"])
        seeds = {"first": int(sc["seed_first"]) + (k - 1) * int(sc["seed_stride"]), "count": int(sc["seed_count"])}
        scfg["seeds"]["search"] = seeds
        scfg["search"] = {"popsize": int(sc["popsize"]), "generations": int(sc["generations"]),
                          "sigma0": float(sc["sigma0"]), "seed": int(sc["seed"]) + k}
        w = scfg.setdefault("objective", {}).setdefault("weights", {})
        w["reg_l1"] = float(w.get("reg_l1", 0.5)) * ratio  # 窄窗口里归一化距离被放大 1/ratio 倍，正则同比缩小，保持原尺度
        scfg["_note"] = "自适应迭代第 %d 轮搜索；信赖域 ±%d%%（收窄参数表），Boss 池含上一轮 NN Boss" % (k, round(100 * sc["trust_region"]))
        if self.cfg["holdout"].get("bootstrap"):
            scfg.setdefault("holdout", {})["bootstrap"] = int(self.cfg["holdout"]["bootstrap"])
        cpath = os.path.join(ctx.dir, "search.config.json")
        write_json(cpath, scfg)
        run_dir = os.path.join(ctx.dir, "search")
        bp = os.path.join(ctx.dir, "patch_in.json")
        base_arg = "none" if (patch.version <= 6 and not patch.params) else bp
        args = [PY, "-m", "tools.balance.search", "--config", cpath, "--out", run_dir, "--param-table", npath,
                "--base-patch", base_arg, "--threads", str(sc["threads"])]
        if self.cfg.get("human"):
            args += ["--human", self.cfg["human"]]
        if sc.get("max_minutes"):
            args += ["--max-minutes", str(sc["max_minutes"])]
        if os.path.isfile(os.path.join(run_dir, "log.csv")):
            args.append("--resume")
        self._run(args, "search")
        base = read_json(os.path.join(run_dir, "baseline.json"))
        top = read_json(os.path.join(run_dir, "top.json"))
        best = top["candidates"][0]["objective"]["total"] if top["candidates"] else None
        return {"run_dir": rel(run_dir), "baseline_total": base["objective"]["total"], "best_total": best,
                "generations_done": top.get("generations_done"), "seeds": seeds, "reg_l1_scale": ratio,
                "narrowed_table": rel(npath), "keys": keys, "pool": pool}

    # --- 5 留出 ---
    def holdout(self, ctx: RoundCtx, search: dict) -> dict:
        hc = self.cfg["holdout"]
        args = [PY, "-m", "tools.balance.holdout", "--run", search["run_dir"], "--workers", str(hc["workers"]),
                "--threads", str(hc["threads"])]
        if hc.get("bootstrap"):
            args += ["--bootstrap", str(hc["bootstrap"])]
        if hc.get("count"):
            args += ["--count", str(hc["count"])]
        self._run(args, "holdout")
        h = read_json(os.path.join(resolve(search["run_dir"]), "holdout.json"))
        fin = h["final"]
        out = {"label": fin["label"], "significant": bool(fin.get("significant")), "reason": fin.get("reason"),
               "holdout_seeds": h["holdout_seeds"], "bootstrap": h["bootstrap"],
               "baseline_total": next(c for c in h["candidates"] if c["label"] == "baseline")["point"]["objective.total"],
               "n_candidates": sum(1 for c in h["candidates"] if c["label"] != "baseline"),
               "ci_note": "95% 区间未校正；iterate.accept_decision 按 n_candidates 做 Bonferroni",
               "candidates": [{"label": c["label"], "total": c["point"]["objective.total"],
                               "delta": c.get("delta_vs_baseline", {}).get("objective.total")} for c in h["candidates"]]}
        if fin["label"]:
            c = next(c for c in h["candidates"] if c["label"] == fin["label"])
            d = c["delta_vs_baseline"]["objective.total"]
            out.update({"point_delta": d["point"], "ci95": d["ci95"], "candidate_total": c["point"]["objective.total"]})
        return out

    # --- 出补丁 ---
    def make_patch(self, ctx: RoundCtx, search: dict, holdout: dict, version: int) -> dict:
        self._run([PY, "-m", "tools.balance.make_patch", "--run", search["run_dir"], "--version", str(version),
                   "--label", holdout["label"]],
                  "make_patch")
        pp = os.path.join(resolve(search["run_dir"]), "patch", "patch_v%d.json" % version)
        patch = read_json(pp)
        table = self._param_table(ctx)
        old = ctx.extra["patch"].values()
        new = {k: float(v) for k, v in patch["params"]}
        start, cum = ctx.extra.get("start_patch"), self.cfg["search"].get("cumulative_trust")
        bad = trust_violations(table, search["keys"], old, new, self.cfg["search"]["trust_region"],
                               anchor_vals=start.values() if (start is not None and cum) else None,
                               anchor_frac=float(cum) if cum else None)
        keyset = set(search["keys"])
        for k in set(old) | set(new):  # 非搜索键必须与 P_k 一致
            if k not in keyset and abs(old.get(k, _default(table, k)) - new.get(k, _default(table, k))) > 1e-6:
                bad.append("%s：非搜索键被改动" % k)
        if bad:
            raise RuntimeError("补丁越出信赖域：\n" + "\n".join(bad))
        patch["source"] = "auto-balance:adaptive"
        patch["evidence"] = dict(patch.get("evidence") or {}, adaptive_round=ctx.k, previous_patch_version=ctx.extra["patch"].version)
        write_json(pp, patch)
        return patch


def _default(table: dict, key: str) -> float:
    return next(float(p["default"]) for p in table["params"] if p["key"] == key)


class RealShipper(Shipper):
    """推送与内嵌：只通过命令行脚本；管理令牌只从环境变量或 ~/.danmaku/admin_token 读取，绝不打印或写入仓库。"""

    def push(self, patch_path: str, server: str) -> dict:
        env = dict(os.environ)
        if not env.get("ADMIN_TOKEN"):
            with open(TOKEN_FILE, "r", encoding="utf-8") as f:
                env["ADMIN_TOKEN"] = f.read().strip()
        r = subprocess.run([PY, "-m", "tools.balance.push", "--server", server, "--patch", resolve(patch_path)],
                           cwd=ROOT, env=env, capture_output=True, text=True)
        return {"returncode": r.returncode, "stdout": r.stdout.strip()[-400:]}

    def embed(self, patch_path: str) -> dict:
        r = subprocess.run([PY, "-m", "tools.balance.embed", "--patch", resolve(patch_path)], cwd=ROOT,
                           capture_output=True, text=True)
        return {"returncode": r.returncode, "stdout": r.stdout.strip()[-400:]}
