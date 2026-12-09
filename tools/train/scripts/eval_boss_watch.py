"""Boss 训练期间的旁路评估（任务 B2）。数据全部是 AI 虚拟玩家对局，不是真人数据。

eval_watch.py 只跟随学生运行目录（models/student_*.udnn）；本脚本是它的 Boss 版本：跟随一个 Boss 运行目录，
每当 models/boss_XXXXX.udnn 出现且 XXXXX 是 --every 的倍数，就用部署路径（danmaku_eval，与网页同一核心挂接点）
在 v7 补丁下对 t0（脚本学生）与 t2/t4 学生各跑 --count 局（留出世界种子 2000001 起、960x720、强化开、3 分钟截断），
向 <run>/eval_watch.csv 追加一行：每档的每分钟击倒、Boss 死亡率、四招每局接受次数与能量占比、拒绝率、有效不同局数。
训练进程（launch.json 的 pid）结束后另评编号最大的最终导出。只读模型文件，不影响训练。
--baseline 路径.udnn（可重复）：开头先评这些模型作对照（例如 boss-b1 最终模型），写在同一 CSV，update 列为标签。

口径提醒：部署路径对 NN 学生 × NN Boss 是确定性的（argmax），局面只随强化抽签变化，distinct_games 往往远小于局数，
所以每行都附有效不同局数；样本少时不要过度解读。patch 通过 danmaku_eval 的 params 写入，补丁版本号 7 与网页一致。

用法（仓库根目录）：
    .venv/Scripts/python.exe tools/train/scripts/eval_boss_watch.py tools/train/runs/boss-b2 --every 120 --threads 4 \
        --patch tools/train/runs/boss-b2/patch_v7.json --baseline b1_final=tools/train/runs/boss-b1/models/boss_07630.udnn
    ... --once            # 只补评现有模型后退出
"""
from __future__ import annotations

import argparse
import csv
import glob
import json
import os
import re
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, ROOT)

from tools.train.danmaku_vec import load_patch_pairs  # noqa: E402
from tools.train.scripts import eval_tiers as et  # noqa: E402
from tools.train.scripts.eval_boss_final import PATTERNS, summarize  # noqa: E402

TIER_DIR = os.path.join(ROOT, "apps", "web", "src", "content", "models")
TIERS = [("t2", "t2-s1_00960.udnn"), ("t4", "t4-s2_02289.udnn")]
FIELDS = ("kills_per_min", "boss_dead_frac", "boss_hits_mean", "reject_rate", "distinct_games") \
    + tuple("accepted_" + p for p in PATTERNS) + tuple("energy_" + p for p in PATTERNS)


def columns():
    return ["update", "model", "wall_s"] + ["%s_%s" % (t, f) for t in ("t0",) + tuple(n for n, _ in TIERS) for f in FIELDS]


def evaluate(boss_path, params, seeds, max_ticks, exe, threads):
    """返回 {档位: summarize 结果}。"""
    inp = {"boss": {"kind": "model", "model": os.path.abspath(boss_path)}, "seeds": seeds, "max_ticks": max_ticks,
           "perks": True, "field": [960, 720], "params": params, "patch_version": 7, "threads": threads,
           "student_tiers": [{"name": "t0", "model": None}] + [
               {"name": n, "model": os.path.join(TIER_DIR, f), "mix": 1000} for n, f in TIERS]}
    with tempfile.TemporaryDirectory() as td:
        ip, op = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(ip, "w", encoding="utf-8") as f:
            json.dump(inp, f)
        r = subprocess.run([os.path.abspath(exe), ip, "-o", op], capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("danmaku_eval 失败（%d）：%s" % (r.returncode, r.stderr))
        with open(op, "r", encoding="utf-8") as f:
            res = json.load(f)
    out = {}
    for t in res["tiers"]:
        g, pt = t["games"], t["metrics"]["patterns"]
        attempts = sum(pt[p]["attempts"] for p in PATTERNS)
        rej = sum(sum(pt[p]["rejected"].values()) for p in PATTERNS)
        out[t["name"]] = summarize(
            [x["kills"] for x in g], [x["ticks"] for x in g], [int(bool(x["boss_dead"])) for x in g],
            [x["boss_hits_taken"] for x in g], [pt[p]["accepted"] for p in PATTERNS],
            [pt[p]["energy_spent"] for p in PATTERNS], rej / attempts if attempts else 0.0,
            et.distinct_games(g, ("ticks", "kills", "boss_hits_taken", "boss_dead", "perk_picks", "deployed")))
    return out


def flat(update, model, wall, res):
    row = {"update": update, "model": model, "wall_s": "%.1f" % wall}
    for t, s in res.items():
        for f in FIELDS:
            if f.startswith("accepted_"):
                v = s["accepted"][f[9:]]
            elif f.startswith("energy_"):
                v = s["energy_share"][f[7:]]
            else:
                v = s[f]
            row["%s_%s" % (t, f)] = "%.4g" % v
    return row


def pid_alive(pid) -> bool:
    if not pid:
        return False
    from tools.train.scripts.status import pid_alive as _alive
    return _alive(int(pid))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("run_dir")
    ap.add_argument("--every", type=int, default=120)
    ap.add_argument("--patch", required=True)
    ap.add_argument("--baseline", action="append", default=[], help="标签=路径.udnn，开头先评")
    ap.add_argument("--first-seed", type=int, default=2000001)
    ap.add_argument("--count", type=int, default=64)
    ap.add_argument("--max-ticks", type=int, default=10800)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--poll", type=float, default=30.0)
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--eval-exe", default=os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe"))
    ap.add_argument("--detach", action="store_true", help="以分离进程重新启动自己，输出写 <run>/eval_boss_watch.log，pid 写 eval_boss_watch.json")
    a = ap.parse_args()
    run = os.path.abspath(a.run_dir if os.path.isabs(a.run_dir) else os.path.join(ROOT, a.run_dir))
    if a.detach:
        import datetime as dt
        argv = [sys.executable, "-u", os.path.abspath(__file__)] + [x for x in sys.argv[1:] if x != "--detach"]
        env = dict(os.environ, PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8")
        log = open(os.path.join(run, "eval_boss_watch.log"), "ab")
        kw = dict(cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        if os.name == "nt":
            flags = 0x00000008 | 0x00000200 | 0x08000000
            try:
                p = subprocess.Popen(argv, creationflags=flags | 0x01000000, **kw)
            except OSError:
                p = subprocess.Popen(argv, creationflags=flags, **kw)
        else:
            p = subprocess.Popen(argv, start_new_session=True, **kw)
        with open(os.path.join(run, "eval_boss_watch.json"), "w", encoding="utf-8") as f:
            json.dump({"pid": p.pid, "argv": argv, "started_at": dt.datetime.now().astimezone().isoformat(
                timespec="seconds")}, f, ensure_ascii=False, indent=1)
        print("已后台启动 eval_boss_watch：pid=%d" % p.pid)
        return 0
    params = [[k, v] for k, v in load_patch_pairs(a.patch)]
    seeds = list(range(a.first_seed, a.first_seed + a.count))
    csv_path = os.path.join(run, "eval_watch.csv")
    cols = columns()
    done = set()
    if os.path.exists(csv_path):
        with open(csv_path, newline="", encoding="utf-8") as f:
            rd = csv.reader(f)
            head = next(rd, None)
            if head != cols:
                raise SystemExit("已有 %s 的表头与本次不一致，不混写" % csv_path)
            done = {r[1] for r in rd if len(r) > 1}
    else:
        with open(csv_path, "w", newline="", encoding="utf-8") as f:
            csv.writer(f).writerow(cols)

    def run_one(update, label, path):
        t0 = time.time()
        res = evaluate(path, params, seeds, a.max_ticks, a.eval_exe, a.threads)
        row = flat(update, label, time.time() - t0, res)
        with open(csv_path, "a", newline="", encoding="utf-8") as f:
            csv.DictWriter(f, fieldnames=cols).writerow(row)
        done.add(label)
        print("[eval_boss_watch] %s %s: %s" % (update, label, " | ".join(
            "%s kpm %.2f 死 %.2f 能量 %s" % (t, s["kills_per_min"], s["boss_dead_frac"], "/".join(
                "%.2f" % s["energy_share"][p] for p in PATTERNS)) for t, s in res.items())), flush=True)

    for spec in a.baseline:
        lab, path = spec.split("=", 1)
        if lab not in done:
            run_one(lab, lab, os.path.join(ROOT, path) if not os.path.isabs(path) else path)
    launch = os.path.join(run, "launch.json")
    pid = None
    if os.path.exists(launch):
        with open(launch, encoding="utf-8") as f:
            pid = json.load(f).get("pid")
    while True:
        alive = pid_alive(pid)
        models = sorted(glob.glob(os.path.join(run, "models", "boss_[0-9]*.udnn")))
        todo = []
        for m in models:
            n = int(re.search(r"boss_(\d+)\.udnn", m).group(1))
            if os.path.basename(m) in done:
                continue
            if n % a.every == 0 or (not alive and m == models[-1]):
                todo.append((n, m))
        for n, m in todo:
            run_one(n, os.path.basename(m), m)
        if a.once or (not alive and not todo):
            return 0
        time.sleep(a.poll)


if __name__ == "__main__":
    sys.exit(main())
