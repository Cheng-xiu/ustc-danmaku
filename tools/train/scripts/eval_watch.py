"""训练期间按 Boss 强度预设分别做留出评估（任务 TR2）。数据全部是 AI 虚拟玩家对局，不是真人数据。

ppo.py 的内置评估只能用与训练相同的 env_args：学生阶段二开了 boss_mix，内置评估的对手就是按权重抽的混合预设，
看不出对每个预设的命中。本脚本作为旁路进程跟随一个学生运行目录：每当 models/student_XXXXX.udnn 出现且
XXXXX 是 --every 的倍数，就用 tools/train/env/eval_presets.py 的训练环境路径（danmaku_vec，auto_reset 关，
numpy 前向 argmax，boss_preset 固定）对每个预设在留出世界种子上各跑一遍，写
<run>/eval/presets_XXXXX.json，并向 <run>/eval_presets.csv 追加一行（每个预设：每局命中、每分钟命中、
Boss 死亡局数、Boss 每分钟击倒、学生平均存活）。只读模型文件，不影响训练进程。

用法（仓库根目录）：
    .venv/Scripts/python.exe tools/train/scripts/eval_watch.py tools/train/runs/student-s2 --every 40 --threads 4
    ... --once            # 只补评现有模型后退出
训练进程（launch.json 的 pid）结束后，另评编号最大的最终导出（如 student_02289，不是 --every 的倍数），
没有待评模型时自动退出。默认用运行目录 bin/ 里的动态库副本（与训练同一份）。

任务 TRI 新增 `--boss-model 标签=路径.udnn`（可重复）：另对 NN Boss 对手评估（训练环境 set_opponent 装载，
学生仍 argmax），列名前缀 `nn_<标签>_`，多一列 `distinct_games`（按每局结果去重的局数；NN 对 NN 两边确定性，
有效样本可能少于种子数）。已有 eval_presets.csv 的表头与本次参数不一致时直接报错，不混写。
"""
from __future__ import annotations

import argparse
import csv
import glob
import json
import os
import re
import sys
import time
import types

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, ROOT)

PRESETS = ("novice", "casual", "skilled", "script")
FIELDS = ("boss_hits_mean", "boss_hits_per_min", "boss_dead", "kills_per_min", "student_survival_s_mean_all")
NN_FIELDS = FIELDS + ("distinct_games",)


def opponent_columns(presets, boss_models):
    """CSV 列（不含 update/model/wall_s）：先各预设，再各 NN Boss。boss_models: [(标签, 路径)]。"""
    return (["%s_%s" % (p, f) for p in presets for f in FIELDS]
            + ["nn_%s_%s" % (lab, f) for lab, _ in boss_models for f in NN_FIELDS])


def parse_boss_model(spec):
    if "=" in spec:
        lab, path = spec.split("=", 1)
    else:
        lab, path = os.path.splitext(os.path.basename(spec))[0], spec
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", lab):
        raise SystemExit("--boss-model 标签只能含字母数字与 _.-：%r" % lab)
    return lab, os.path.abspath(path if os.path.isabs(path) else os.path.join(ROOT, path))


def pid_alive(pid) -> bool:
    if not pid:
        return False
    from tools.train.scripts.status import pid_alive as _alive
    return _alive(int(pid))


def select_models(models, done, every, alive, mtime, now, settle=3.0):
    """挑出本轮要评的模型。models: {更新号: 路径}；返回 (todo [(更新号, 路径)], pending 数)。

    评编号为 every 倍数的模型；训练进程已不在时另评编号最大的那个（最终导出，如 2289 不是 40 的倍数）。
    写出不足 settle 秒的算 pending（下一轮再评），调用方有 pending 时不应退出。"""
    final = max(models) if (models and not alive) else None
    todo, pending = [], 0
    for k in sorted(models):
        if k in done or not (k % every == 0 or k == final):
            continue
        if now - mtime(models[k]) > settle:
            todo.append((k, models[k]))
        else:
            pending += 1
    return todo, pending


def main() -> int:
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("run_dir")
    ap.add_argument("--every", type=int, default=40)
    ap.add_argument("--presets", nargs="+", default=list(PRESETS))
    ap.add_argument("--first-seed", type=int, default=2000001)
    ap.add_argument("--count", type=int, default=64)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--poll", type=float, default=20.0)
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--boss-model", action="append", default=[],
                    help="另评 NN Boss 对手：标签=Boss UDNN1 路径，可重复（任务 TRI）")
    ap.add_argument("--lib", default=None, help="动态库；默认 <run>/bin/danmaku_env.dll（或 .so）")
    ap.add_argument("--detach", action="store_true",
                    help="以分离进程重新启动自己（同 launch.py 的标志），输出写 <run>/eval_watch.log，pid 写 <run>/eval_watch.json")
    a = ap.parse_args()
    run = a.run_dir if os.path.isabs(a.run_dir) else os.path.join(ROOT, a.run_dir)
    if a.detach:
        import datetime as dt
        import subprocess
        argv = [sys.executable, "-u", os.path.abspath(__file__)] + [x for x in sys.argv[1:] if x != "--detach"]
        env = dict(os.environ, PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8")
        log = open(os.path.join(run, "eval_watch.log"), "ab")
        kw = dict(cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        if os.name == "nt":
            flags = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED_PROCESS | NEW_PROCESS_GROUP | NO_WINDOW
            try:
                p = subprocess.Popen(argv, creationflags=flags | 0x01000000, **kw)  # | BREAKAWAY_FROM_JOB
            except OSError:
                p = subprocess.Popen(argv, creationflags=flags, **kw)
        else:
            p = subprocess.Popen(argv, start_new_session=True, **kw)
        with open(os.path.join(run, "eval_watch.json"), "w", encoding="utf-8") as f:
            json.dump({"pid": p.pid, "argv": argv, "started_at": dt.datetime.now().astimezone().isoformat(
                timespec="seconds")}, f, ensure_ascii=False, indent=1)
        print("已后台启动 eval_watch：pid=%d，日志 %s" % (p.pid, os.path.join(run, "eval_watch.log")))
        return 0
    lib = a.lib or os.path.join(run, "bin", "danmaku_env.dll" if os.name == "nt" else "libdanmaku_env.so")
    if os.path.exists(lib):
        os.environ["DANMAKU_ENV_LIB"] = lib
    from tools.train import udnn  # noqa: E402
    from tools.train.env import eval_presets as ep  # noqa: E402
    from tools.train.scripts import eval_tiers as et  # noqa: E402

    seeds = list(range(a.first_seed, a.first_seed + a.count))
    ns = types.SimpleNamespace(randomize=0.0, max_ticks=7200, no_perks=False, threads=a.threads)
    os.makedirs(os.path.join(run, "eval"), exist_ok=True)
    csv_path = os.path.join(run, "eval_presets.csv")
    boss_models = [parse_boss_model(b) for b in a.boss_model]
    cols = ["update", "model", "wall_s"] + opponent_columns(a.presets, boss_models)
    done = set()
    if os.path.exists(csv_path):
        with open(csv_path, encoding="utf-8", newline="") as f:
            rd = csv.DictReader(f)
            if list(rd.fieldnames or []) != cols:
                raise SystemExit("%s 的表头与本次 --presets/--boss-model 不一致，换一个运行目录或先移走旧文件" % csv_path)
            done = {int(r["update"]) for r in rd}
    else:
        with open(csv_path, "w", encoding="utf-8", newline="") as f:
            csv.writer(f).writerow(cols)
    bad = {}
    pid = None
    lp = os.path.join(run, "launch.json")
    if os.path.exists(lp):
        with open(lp, encoding="utf-8") as f:
            pid = json.load(f).get("pid")
    print("[eval_watch] %s every=%d presets=%s seeds=%d..%d lib=%s pid=%s" % (
        run, a.every, a.presets, seeds[0], seeds[-1], os.environ.get("DANMAKU_ENV_LIB"), pid), flush=True)
    while True:
        # 先判存活再列目录：训练进程退出前写出的最终模型（编号通常不是 --every 的倍数，如 2289）也要评；
        # 刚写出不足 3 秒的模型记为 pending，下一轮再评，且有 pending 时不退出（否则训练刚结束就会漏评最终模型）。
        alive = pid_alive(pid)
        models = {}
        for m in sorted(glob.glob(os.path.join(run, "models", "student_[0-9]*.udnn"))):
            models[int(re.search(r"_(\d+)\.udnn$", m).group(1))] = m
        todo, pending = select_models(models, done, a.every, alive, os.path.getmtime, time.time())
        for k, m in todo:
            try:
                with open(m, "rb") as f:
                    udnn.read_udnn(f.read())
            except Exception as e:  # 正在写：下一轮再试；连续 3 次读不出就放弃，免得训练结束后无限重试
                bad[k] = bad.get(k, 0) + 1
                print("[eval_watch] 跳过 %s（第 %d 次）：%s" % (m, bad[k], e), flush=True)
                if bad[k] >= 3:
                    done.add(k)
                continue
            t0 = time.time()
            out = {"data_source": "AI virtual players (student policy vs script Boss presets / NN Boss), not human data",
                   "path": "env_path (danmaku_vec, numpy argmax, auto_reset off)", "model": m.replace("\\", "/"),
                   "update": k, "seeds": [seeds[0], seeds[-1]], "randomize": 0.0, "max_ticks": 7200, "perks": True,
                   "presets": {}}
            row = {"update": k, "model": os.path.basename(m)}
            for p in a.presets:
                res, _ = ep.env_path(m, p, seeds, ns)
                out["presets"][p] = {"env_path": res}
                for f in FIELDS:
                    row["%s_%s" % (p, f)] = round(float(res[f]), 4)
            for lab, bp in boss_models:
                res, _ = et.env_eval(m, (lab, None, bp), seeds, 7200, 0.0, a.threads, True, None)
                out["presets"]["nn_" + lab] = {"env_path": res, "boss_model": bp.replace("\\", "/")}
                for f in NN_FIELDS:
                    row["nn_%s_%s" % (lab, f)] = round(float(res[f]), 4)
            row["wall_s"] = round(time.time() - t0, 1)
            with open(os.path.join(run, "eval", "presets_%05d.json" % k), "w", encoding="utf-8") as f:
                json.dump(out, f, ensure_ascii=False, indent=1)
                f.write("\n")
            with open(csv_path, "a", encoding="utf-8", newline="") as f:
                csv.DictWriter(f, cols).writerow(row)
            done.add(k)
            print("[eval_watch] upd %d (%.1fs) " % (k, row["wall_s"]) + " | ".join(
                "%s 命中/局 %.3f 死 %d 击倒/分 %.2f 存活 %.1fs" % (
                    p, row[p + "_boss_hits_mean"], row[p + "_boss_dead"], row[p + "_kills_per_min"],
                    row[p + "_student_survival_s_mean_all"]) for p in a.presets) + "".join(
                " | NN %s 命中/局 %.3f 死 %d 击倒/分 %.2f 存活 %.1fs 不同局 %d" % (
                    lab, row["nn_%s_boss_hits_mean" % lab], row["nn_%s_boss_dead" % lab],
                    row["nn_%s_kills_per_min" % lab], row["nn_%s_student_survival_s_mean_all" % lab],
                    row["nn_%s_distinct_games" % lab]) for lab, _ in boss_models), flush=True)
        if a.once or (not alive and not todo and not pending):
            break
        time.sleep(a.poll)
    print("[eval_watch] 结束（训练进程 %s）" % ("存活" if pid_alive(pid) else "未运行"), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
