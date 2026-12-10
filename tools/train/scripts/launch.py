"""按配置文件启动 PPO 训练（任务 TR1）。

用法（仓库根目录）：
    .venv/Scripts/python.exe tools/train/scripts/launch.py tools/train/configs/student-s1.json            # 后台分离启动
    .venv/Scripts/python.exe tools/train/scripts/launch.py tools/train/configs/student-s1.json --foreground
    .venv/Scripts/python.exe tools/train/scripts/launch.py CFG --resume       # 从 out_dir/ckpt/last.pt 续训
    .venv/Scripts/python.exe tools/train/scripts/launch.py CFG --set total_steps=1000000 --out-dir X   # 试跑覆盖

做的事：
1. 读配置 JSON（键见 tools/train/configs/student-s1.json），拼出 `python -m tools.train.ppo ...` 命令；
2. 把当前 build/train-env 下的动态库复制到 <out_dir>/bin/ 并用 DANMAKU_ENV_LIB 指向副本——
   训练期间别的任务重建 build/train-env 不会被锁住，也不会让训练换到另一份库；
3. 后台模式用 DETACHED_PROCESS + 新进程组（能脱离作业对象时同时脱离）启动，stdout/stderr 写
   <out_dir>/train.log，进程信息写 <out_dir>/launch.json（pid、命令行、启动时间、库的 sha256）。
本脚本只启动进程，不改训练框架。
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
_VENV_PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
# 仓库根有 .venv 时行为不变；git 工作树（如经济 v2 的 D:/ustc-danmaku-econ）没有 .venv，可用 DMK_TRAIN_PYTHON 指定解释器，
# 否则回退到运行本脚本的解释器（原来会直接因找不到 .venv 而失败）。
PY = os.environ.get("DMK_TRAIN_PYTHON") or (
    _VENV_PY if os.name == "nt" and os.path.exists(_VENV_PY) else sys.executable)
LIB_NAME = "danmaku_env.dll" if os.name == "nt" else "libdanmaku_env.so"

DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
CREATE_NO_WINDOW = 0x08000000


def sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def build_argv(cfg: dict, out_dir: str, resume: bool) -> list:
    ppo = dict(cfg["ppo"])
    argv = [PY, "-u", "-m", "tools.train.ppo"]
    for k, v in ppo.items():
        flag = "--" + k.replace("_", "-")
        if isinstance(v, bool):
            if v:
                argv.append(flag)
            continue
        if isinstance(v, list):
            argv.append(flag)
            argv += [str(x) for x in v]
            continue
        if v is None:
            continue
        argv += [flag, str(v)]
    for k, v in cfg.get("env_args", {}).items():
        argv += ["--env-arg", "%s=%s" % (k, json.dumps(v, separators=(",", ":")))]
    argv += ["--out-dir", out_dir, "--run-name", cfg["name"]]
    if resume:
        argv.append("--resume")
    return argv


def parse_value(s: str):
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        return s


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("config")
    ap.add_argument("--foreground", action="store_true", help="前台运行（试跑用），不分离")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--out-dir", default=None, help="覆盖配置里的 out_dir")
    ap.add_argument("--name", default=None, help="覆盖配置里的 name")
    ap.add_argument("--set", action="append", default=[], help="覆盖 ppo 段的键：key=JSON值，可重复")
    ap.add_argument("--set-env", action="append", default=[], help="覆盖 env_args 段的键：key=JSON值，可重复")
    a = ap.parse_args()

    with open(a.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    for item in a.set:
        k, v = item.split("=", 1)
        cfg["ppo"][k] = parse_value(v)
    for item in a.set_env:
        k, v = item.split("=", 1)
        cfg.setdefault("env_args", {})[k] = parse_value(v)
    if a.name:
        cfg["name"] = a.name
    out_dir = a.out_dir or cfg["out_dir"]
    out_abs = os.path.join(ROOT, out_dir) if not os.path.isabs(out_dir) else out_dir
    os.makedirs(os.path.join(out_abs, "bin"), exist_ok=True)

    src_lib = os.environ.get("DANMAKU_ENV_LIB") or os.path.join(ROOT, "build", "train-env", LIB_NAME)
    dst_lib = os.path.join(out_abs, "bin", LIB_NAME)
    if not (a.resume and os.path.exists(dst_lib)):
        shutil.copy2(src_lib, dst_lib)       # 续训时沿用旧副本，保证同一份环境

    env = dict(os.environ)
    env["DANMAKU_ENV_LIB"] = dst_lib
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    for k, v in cfg.get("process_env", {}).items():
        env[k] = str(v)

    argv = build_argv(cfg, out_dir, a.resume)
    info = {"name": cfg["name"], "config": os.path.relpath(os.path.abspath(a.config), ROOT).replace("\\", "/"),
            "argv": argv, "cwd": ROOT, "out_dir": out_dir, "lib": dst_lib, "lib_sha256": sha256(dst_lib),
            "lib_source": src_lib, "started_at": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
            "resume": a.resume, "foreground": a.foreground}
    with open(os.path.join(out_abs, "config.used.json"), "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=1)

    if a.foreground:
        info["pid"] = os.getpid()
        with open(os.path.join(out_abs, "launch.json"), "w", encoding="utf-8") as f:
            json.dump(info, f, ensure_ascii=False, indent=1)
        return subprocess.call(argv, cwd=ROOT, env=env)

    log = open(os.path.join(out_abs, "train.log"), "ab")
    flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW if os.name == "nt" else 0
    kw = dict(cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
    if os.name == "nt":
        try:
            p = subprocess.Popen(argv, creationflags=flags | CREATE_BREAKAWAY_FROM_JOB, **kw)
            info["breakaway_from_job"] = True
        except OSError:
            p = subprocess.Popen(argv, creationflags=flags, **kw)
            info["breakaway_from_job"] = False
    else:
        p = subprocess.Popen(argv, start_new_session=True, **kw)
    info["pid"] = p.pid
    with open(os.path.join(out_abs, "launch.json"), "w", encoding="utf-8") as f:
        json.dump(info, f, ensure_ascii=False, indent=1)
    print("已后台启动 %s：pid=%d，日志 %s" % (cfg["name"], p.pid, os.path.join(out_dir, "train.log")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
