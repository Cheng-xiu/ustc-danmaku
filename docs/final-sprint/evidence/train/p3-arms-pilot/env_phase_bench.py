"""只测环境步进（不含 PPO 更新）：b1_07630 argmax 当 Boss，1024 环境 × 6 线程，按 128 步一块记录 env-only 吞吐与
环境“局内年龄”，看长局后期（>7200 tick，多学生、多子弹）每步是否变慢。对手：3/4 环境装 t1/t2/t3 内嵌模型（各 1/4），
1/4 为核心脚本学生，近似训练对手池。econ40 配置的 env_args（v7 补丁 + econ 40/150 + randomize 0.5 + 45 键 + 强化）。

用法：python env_phase_bench.py MAX_TICKS STEPS OUT.json
"""
import io
import json
import sys
import time

import numpy as np

sys.path.insert(0, ".")
from tools.train import udnn  # noqa: E402
from tools.train.danmaku_vec import make_env  # noqa: E402

MAX_TICKS, STEPS, OUT = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
cfg = json.load(io.open("tools/train/configs/boss-p3-econ40.json", encoding="utf-8"))
ea = dict(cfg["env_args"])
ea["max_ticks"] = MAX_TICKS
ea["threads"] = 6
N = 1024
env = make_env("boss", N, 52, **ea)
models = ["apps/web/src/content/models/%s.udnn" % m for m in ("t1-s1_00080", "t2-s1_00960", "t3-s2_00400")]
for i, m in enumerate(models):
    mask = np.zeros(N, bool)
    mask[(i + 1) * N // 4:(i + 2) * N // 4] = True
    env.set_opponent(open(m, "rb").read(), mask)
boss = udnn.read_udnn(open("apps/web/src/content/models/boss-b1_07630.udnn", "rb").read())
heads = env.head_dims
obs = env.reset(52)
age = np.zeros(N, np.int64)
blocks = []
t_env = 0.0
t_blk = time.perf_counter()
env_blk = 0.0
ages = []
for s in range(STEPS):
    o = obs[:, 0, :]
    logits = udnn.forward(boss, o)
    mask = env.action_mask()[:, 0, :]
    act = np.zeros((N, 1, len(heads)), np.int32)
    off = 0
    for h, (lg, d) in enumerate(zip(logits, heads)):
        lg = np.where(mask[:, off:off + d], lg, -np.inf)
        act[:, 0, h] = np.argmax(lg, axis=1)
        off += d
    t = time.perf_counter()
    obs, rew, dones, infos = env.step(act)
    env_blk += time.perf_counter() - t
    age += 1
    ages.append(float(age.mean()))
    age[dones] = 0
    if (s + 1) % 128 == 0:
        now = time.perf_counter()
        blocks.append({"block": len(blocks), "env_sps": 128 * N / env_blk, "wall_sps": 128 * N / (now - t_blk),
                       "mean_age_ticks": 6 * float(np.mean(ages))})
        ages, env_blk, t_blk = [], 0.0, now
env.close()


def agg(bs):
    if not bs:
        return None
    return {"blocks": len(bs), "env_sps_mean_harmonic": len(bs) / sum(1 / b["env_sps"] for b in bs),
            "mean_age_ticks": sum(b["mean_age_ticks"] for b in bs) / len(bs)}


early = [b for b in blocks if b["mean_age_ticks"] <= 7200]
late = [b for b in blocks if b["mean_age_ticks"] > 7200]
res = {"max_ticks": MAX_TICKS, "steps": STEPS, "num_envs": N, "threads": 6,
       "all": agg(blocks), "age_le_7200": agg(early), "age_gt_7200": agg(late), "blocks": blocks,
       "note": "env-only：只计 env.step 耗时；Boss = b1_07630 argmax（numpy 前向），对手 1/4 脚本 + t1/t2/t3 各 1/4"}
json.dump(res, open(OUT, "w", encoding="utf-8"), indent=1)
print(json.dumps({k: v for k, v in res.items() if k != "blocks"}, ensure_ascii=False))
for b in blocks[::5]:
    print("block %3d  env_sps %7.0f  wall_sps %7.0f  mean_age %6.0f tick" % (b["block"], b["env_sps"], b["wall_sps"],
                                                                           b["mean_age_ticks"]))
