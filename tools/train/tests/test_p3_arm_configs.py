"""经济 v2 P3 三臂训练配置（boss-p3-econ40 / boss-p3-econ80 / boss-p3-ctrl）的一致性检查。

三臂只允许在 name/description/out_dir/league 目录/arm 说明、econ 5 键的基值、rand_keys 是否含 econ 键上不同；
seed、步数、对手池、补丁、PPO 超参、其余 env_args 必须逐项相同。另查：冷启动（无 init_udnn/init_from）、奖励不变
（不传 reward）、三个运行目录互不相同、检查点定期保存、能用含 econ.* 的库建环境（需要动态库，缺失时跳过）。
运行：.venv/Scripts/python.exe -m unittest tools.train.tests.test_p3_arm_configs
"""
import copy
import json
import os
import unittest

from tools.train.danmaku_vec import DEFAULT_RAND_TOKEN, load_lib, make_env, param_table
from tools.train.tests.test_danmaku_env import HAVE_LIB

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
ARMS = ("econ40", "econ80", "ctrl")
ECON_KEYS = ["econ.ring.escalation_permille", "econ.course.escalation_permille", "econ.mine.escalation_permille",
             "econ.shower.escalation_permille", "econ.cost_cap_margin_permille"]
EXPECT = {"econ40": (40, 150, True), "econ80": (80, 150, True), "ctrl": (0, 0, False)}


def load(arm):
    with open(os.path.join(ROOT, "tools", "train", "configs", "boss-p3-%s.json" % arm), encoding="utf-8") as f:
        return json.load(f)


def strip(cfg):
    """去掉允许不同的字段，剩下的三臂必须逐项相同。"""
    c = copy.deepcopy(cfg)
    for k in ("name", "description", "out_dir", "arm"):
        c.pop(k, None)
    c["ppo"].pop("league_dir")
    c["league"].pop("dir")
    c["env_args"].pop("params")
    c["env_args"].pop("rand_keys")
    return c


class P3ArmConfigs(unittest.TestCase):
    def setUp(self):
        self.cfg = {a: load(a) for a in ARMS}

    def test_only_econ_differs(self):
        base = strip(self.cfg["ctrl"])
        for a in ARMS:
            self.assertEqual(strip(self.cfg[a]), base, a)

    def test_econ_values_and_randomization(self):
        for a, (alpha, r, rand) in EXPECT.items():
            e = self.cfg[a]["env_args"]
            self.assertEqual(e["params"], {**{k: alpha for k in ECON_KEYS[:4]}, ECON_KEYS[4]: r}, a)
            self.assertEqual(e["rand_keys"], [DEFAULT_RAND_TOKEN] + (ECON_KEYS if rand else []), a)
            self.assertEqual(e["randomize"], 0.5)
            self.assertEqual(self.cfg[a]["arm"]["id"], a)

    def test_cold_start_reward_unchanged_dirs_distinct(self):
        outs, leagues = set(), set()
        for a in ARMS:
            c = self.cfg[a]
            p = c["ppo"]
            self.assertNotIn("init_udnn", p)
            self.assertNotIn("init_from", p)
            self.assertNotIn("reward", c["env_args"])           # 奖励不变：库默认 Boss 权重
            self.assertEqual(c["out_dir"], "tools/train/runs/boss-p3-%s" % a)
            self.assertEqual(p["league_dir"], c["out_dir"] + "/league")
            self.assertEqual(c["league"]["dir"], p["league_dir"])
            self.assertGreater(p["ckpt_every"], 0)
            self.assertLessEqual(p["ckpt_every"], 40)
            self.assertGreater(p["eval_every"], 0)
            self.assertEqual(p["total_steps"] % 50_000_000, 0)
            self.assertEqual((p["script_prob"], p["recency"]), (0.25, 0.0))
            self.assertEqual(sorted(c["league"]["members"]), ["t1-s1_00080.udnn", "t2-s1_00960.udnn",
                                                              "t3-s2_00400.udnn"])
            self.assertEqual(c["env_args"]["patch"], "docs/final-sprint/evidence/balance/v7/patch_v7.json")
            outs.add(c["out_dir"])
            leagues.add(p["league_dir"])
        self.assertEqual(len(outs), 3)
        self.assertEqual(len(leagues), 3)

    @unittest.skipUnless(HAVE_LIB, "需要训练环境动态库")
    def test_env_creates(self):
        if "econ.ring.escalation_permille" not in param_table(load_lib()):
            self.skipTest("动态库不含 econ.* 键")
        for a in ARMS:
            ea = dict(self.cfg[a]["env_args"])
            ea["threads"] = 2
            ea["patch"] = os.path.join(ROOT, ea["patch"])
            env = make_env("boss", 4, 52, **ea)
            try:
                self.assertEqual(env.feature_version, 1)
                self.assertEqual(env.obs_dim, 232)
                self.assertEqual(env.config.rand_key_count, 45 if EXPECT[a][2] else 40)
                self.assertEqual(env.config.override_count, 35)   # v7 补丁 30 键 + econ 5 键
            finally:
                env.close()


if __name__ == "__main__":
    unittest.main()
