"""训练状态查看（任务 TR1）。

用法：.venv/Scripts/python.exe tools/train/scripts/status.py [运行目录，默认 tools/train/runs/student-s1] [--evals N]
打印：进程是否存活、最新更新号/步数/回报/熵/KL、最近 N 次评估、最新导出模型、预计完成时间。
只读，不影响训练。
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import glob
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))


def pid_alive(pid: int) -> bool:
    if os.name == "nt":
        r = subprocess.run(["tasklist", "/FI", "PID eq %d" % pid, "/NH", "/FO", "CSV"], capture_output=True, text=True)
        return ('"%d"' % pid) in r.stdout
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def fnum(v, fmt="%.4g"):
    try:
        return fmt % float(v)
    except (TypeError, ValueError):
        return "-"


def main() -> int:
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("run_dir", nargs="?", default="tools/train/runs/student-s1")
    ap.add_argument("--evals", type=int, default=3)
    a = ap.parse_args()
    d = a.run_dir if os.path.isabs(a.run_dir) else os.path.join(ROOT, a.run_dir)
    info = {}
    lp = os.path.join(d, "launch.json")
    if os.path.exists(lp):
        with open(lp, encoding="utf-8") as f:
            info = json.load(f)
    pid = info.get("pid")
    alive = pid_alive(int(pid)) if pid else False
    print("运行目录：%s" % os.path.relpath(d, ROOT))
    print("进程：pid=%s %s；启动于 %s" % (pid, "存活" if alive else "未运行", info.get("started_at", "?")))
    cfg = {}
    cp = os.path.join(d, "config.used.json")
    if os.path.exists(cp):
        with open(cp, encoding="utf-8") as f:
            cfg = json.load(f)
    rows = []
    logp = os.path.join(d, "log.csv")
    if os.path.exists(logp):
        with open(logp, encoding="utf-8", newline="") as f:
            rows = list(csv.DictReader(f))
    train_rows = [r for r in rows if r.get("sps")]
    eval_rows = [r for r in rows if r.get("eval_return")]
    if train_rows:
        r = train_rows[-1]
        ppo = cfg.get("ppo", {})
        per_upd = int(ppo.get("num_envs", 0)) * int(ppo.get("horizon", 0))
        total = int(ppo.get("total_steps", 0))
        n_upd = -(-total // per_upd) if per_upd else 0
        steps = int(r["env_steps"])
        print("最新更新：%s/%s  环境步 %s (%.1f%%)  用时 %.2f h  sps %s" % (
            r["update"], n_upd or "?", "{:,}".format(steps), 100.0 * steps / total if total else 0,
            float(r["time_s"]) / 3600, fnum(r["sps"], "%.0f")))
        recent = [x for x in train_rows[-20:] if x.get("mean_return")]
        if recent:
            mr = sum(float(x["mean_return"]) for x in recent) / len(recent)
            print("训练回报（最近 %d 次更新均值）%.4f；最新一行 ret=%s len=%s ent=%s kl=%s clip=%s ev=%s lr=%s" % (
                len(recent), mr, fnum(r["mean_return"]), fnum(r["mean_length"]), fnum(r["entropy"]),
                fnum(r["approx_kl"]), fnum(r["clipfrac"]), fnum(r["explained_var"]), fnum(r["lr"])))
        if total and len(train_rows) >= 2:
            sps_now = float(r["sps"])
            if sps_now > 0:
                remain = (total - steps) / sps_now
                eta = dt.datetime.now() + dt.timedelta(seconds=remain)
                print("预计还需 %.2f h，约 %s 完成（按累计平均 sps 估算）" % (remain / 3600, eta.strftime("%m-%d %H:%M")))
    keys = ["eval_return", "eval_length", "eval_kills", "eval_ticks", "eval_boss_hits", "eval_student_hits",
            "eval_deployed", "eval_boss_dead", "eval_gpa"]
    for r in eval_rows[-a.evals:]:
        print("评估 @upd %s 步 %s：%s" % (r["update"], "{:,}".format(int(r["env_steps"])),
                                     " ".join("%s=%s" % (k[5:], fnum(r.get(k))) for k in keys)))
    models = sorted(glob.glob(os.path.join(d, "models", "*_[0-9]*.udnn")))
    if models:
        m = models[-1]
        print("最新导出：%s（共 %d 个编号模型，%s）" % (os.path.relpath(m, ROOT), len(models),
              dt.datetime.fromtimestamp(os.path.getmtime(m)).strftime("%m-%d %H:%M:%S")))
    tl = os.path.join(d, "train.log")
    if os.path.exists(tl):
        with open(tl, "rb") as f:
            f.seek(max(0, os.path.getsize(tl) - 600))
            tail = f.read().decode("utf-8", "replace").strip().splitlines()[-2:]
        print("train.log 末尾：")
        for line in tail:
            print("  " + line)
    if not alive and os.path.exists(os.path.join(d, "summary.json")):
        print("summary.json 已写出：训练已正常结束")
    return 0


if __name__ == "__main__":
    sys.exit(main())
