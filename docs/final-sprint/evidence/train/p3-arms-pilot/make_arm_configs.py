"""由 tools/train/configs/boss-p3-econ.json 派生 P3 三臂配置（econ40 / econ80 / ctrl）。

只改：name、description、out_dir、league 目录、冷启动（去掉 init_udnn，lr 6e-4，seed 52）、torch/env 线程、
max_ticks、total_steps、econ 基值与是否随机化 econ。其余（PPO 超参、对手池、v7 补丁、randomize 0.5、强化、场地、
frame_skip、student_mix、奖励）三臂逐项相同。用法：python make_arm_configs.py MAX_TICKS TOTAL_STEPS
"""
import copy
import io
import json
import sys

MAX_TICKS = int(sys.argv[1])
TOTAL_STEPS = int(sys.argv[2])
SRC = "tools/train/configs/boss-p3-econ.json"
ECON_KEYS = ["econ.ring.escalation_permille", "econ.course.escalation_permille", "econ.mine.escalation_permille",
             "econ.shower.escalation_permille", "econ.cost_cap_margin_permille"]

base = json.load(io.open(SRC, encoding="utf-8"))

ARMS = {
    "econ40": dict(alpha=40, r=150, rand_econ=True,
                   what="四招 α=40‰、r=150‰ 为基值，econ 5 键与默认 40 键一起做 0.5 强度局部随机化"
                        "（α∈[20,95]，r∈[75,225]；区间按 danmaku_env.c build_episode_config 与 param_table.c 调参区间推算）"),
    "econ80": dict(alpha=80, r=150, rand_econ=True,
                   what="四招 α=80‰、r=150‰ 为基值，econ 5 键与默认 40 键一起做 0.5 强度局部随机化"
                        "（α∈[40,115]，r∈[75,225]）"),
    "ctrl": dict(alpha=0, r=0, rand_econ=False,
                 what="对照臂：α=0、r=0（递增费关闭，与 v7 规则逐位相同），econ 键不随机化（rand_keys 只有 @default）；"
                      "用来区分“递增费的效果”与“冷启动重训本身的效果”"),
}

for arm, spec in ARMS.items():
    c = copy.deepcopy(base)
    name = "boss-p3-%s" % arm
    run_dir = "tools/train/runs/%s" % name
    c["name"] = name
    c["description"] = (
        "经济 v2 P3 三臂之 %s（docs/final-sprint/economy-v2-p3-train.md §9）：%s。冷启动（不热启动 b1_07630，"
        "避免继承“不用桃李苑/金矿”的锁死）；观测不变（AI_FEATURE_VERSION 1、Boss 232 维）；奖励不变（不传 reward，"
        "b_use 全 0，无均匀使用奖励、无动作掩码课程、不强制选招）；对手 = t0 核心脚本学生 + 网页 t1–t3 内嵌模型各 0.25；"
        "v7 补丁 + randomize 0.5 + 强化 + 960x720。三臂（econ40/econ80/ctrl）只在 econ 基值与是否随机化 econ 上不同，"
        "seed/步数/对手池/补丁/超参逐项相同。全部为 AI 虚拟玩家对局，不是真人数据。" % (arm, spec["what"]))
    c["out_dir"] = run_dir
    p = c["ppo"]
    p.pop("init_udnn", None)
    p["seed"] = 52
    p["lr"] = 0.0006
    p["torch_threads"] = 2
    p["total_steps"] = TOTAL_STEPS
    p["league_dir"] = run_dir + "/league"
    e = c["env_args"]
    e["threads"] = 6
    e["max_ticks"] = MAX_TICKS
    e["rand_keys"] = ["@default"] + (ECON_KEYS if spec["rand_econ"] else [])
    e["params"] = {k: spec["alpha"] for k in ECON_KEYS[:4]}
    e["params"][ECON_KEYS[4]] = spec["r"]
    c["league"]["dir"] = run_dir + "/league"
    c.pop("init_note", None)
    c["arm"] = {
        "id": arm, "alpha_permille": spec["alpha"], "cap_margin_permille": spec["r"],
        "econ_randomized": spec["rand_econ"],
        "note": ("三臂共同：冷启动、seed 52（训练 reset 种子 52，联赛抽签 RandomState(53)，内置评估种子 1000000007）、"
                 "lr 6e-4→10%%、熵 0.01→0.003、1024 环境 × 128 步、env 6 线程 + torch 2 线程、max_ticks %d、"
                 "total_steps %d。ctrl 不随机化 econ：每个随机化键都从同一条逐局随机流抽一次，所以 ctrl 与 econ 臂的"
                 "学生 mix 等后续抽签不是逐位对齐的，只是同分布（方案文档 §2.4）。" % (MAX_TICKS, TOTAL_STEPS)),
    }
    c["seeds"] = {"train_reset_seed": 52, "league_rng_seed": 53, "ppo_eval_reset_seed": 1000000007}
    out = "tools/train/configs/%s.json" % name
    with io.open(out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(c, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(out, len(e["rand_keys"]), e["params"])
