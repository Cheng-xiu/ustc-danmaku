"""训练环境的补丁参数（patch / params 字段）测试（任务 B2）。

要点：补丁值是 960x720 参考值，必须先写参数再缩放场地（契约 §3.2）；环境里的配置哈希与网页同补丁的配置哈希一致
（环境不写补丁版本号，版本号只进哈希、不影响玩法，所以对照“版本号未改”的哈希，另断言版本号 7 的哈希确实不同）。
需要先构建：bash tools/train/env/build.sh。
运行：.venv/Scripts/python.exe -m unittest tools.train.tests.test_patch_params
"""
import ctypes
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest

import numpy as np

from tools.train.danmaku_vec import ROOT, default_lib_path, load_patch_pairs, make_env, merge_params

EVAL_EXE = os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe" if sys.platform.startswith("win") else "danmaku_eval")
HAVE_LIB = os.path.exists(default_lib_path()) and os.path.exists(EVAL_EXE)
PATCH = os.path.join(ROOT, "tools", "train", "runs", "boss-b2", "patch_v7.json")
HASH_OFFSET = 44  # DmkEpisodeStats.config_hash 的字节偏移（11 个 4 字节字段之后）


def env_config_hash(role, field=(960, 720), **kw):
    """跑一个 60 tick 的短局，从 dmk_episode_stats 读出该局世界配置的哈希（局终时的快照）。"""
    e = make_env(role, 2, seed=1, randomize=0, perks=True, max_ticks=60, field=list(field), threads=1, **kw)
    try:
        a = np.zeros((2, e.max_agents, len(e.head_dims)), np.int32)
        for _ in range(30):
            e.step(a)
        buf = ctypes.create_string_buffer(e._lib.dmk_episode_stats_size())
        assert e._lib.dmk_episode_stats(ctypes.c_void_p(e._h), 0, buf)
        assert struct.unpack_from("<i", buf.raw, 0)[0] == 1  # valid
        return struct.unpack_from("<I", buf.raw, HASH_OFFSET)[0]
    finally:
        e.close()


def eval_config_hash(params, patch_version=None, field=(960, 720)):
    spec = {"params": params, "boss": {"kind": "script"}, "student_tiers": [{"name": "t0", "model": None, "mix": 0}],
            "seeds": [1], "max_ticks": 60, "perks": True, "field": list(field)}
    if patch_version is not None:
        spec["patch_version"] = patch_version
    with tempfile.TemporaryDirectory() as td:
        inp, out = os.path.join(td, "in.json"), os.path.join(td, "out.json")
        with open(inp, "w") as f:
            json.dump(spec, f)
        subprocess.run([EVAL_EXE, inp, "-o", out], check=True, capture_output=True, timeout=120)
        with open(out, encoding="utf-8") as f:
            return json.load(f)["tiers"][0]["config_hash"]


class MergeTests(unittest.TestCase):
    def test_merge_order_and_override(self):
        m = merge_params({"params": [["ring.cost", 35], ["course.cost", 54]]}, {"course.cost": 50, "mine.cost": 20})
        self.assertEqual(m, [("ring.cost", 35), ("course.cost", 50), ("mine.cost", 20)])
        self.assertEqual(merge_params(None, None), [])

    def test_bad_patch(self):
        with self.assertRaises(ValueError):
            merge_params({"nope": 1}, None)


@unittest.skipUnless(HAVE_LIB and os.path.exists(PATCH), "需要 build/train-env 与 boss-b2/patch_v7.json")
class PatchEnvTests(unittest.TestCase):
    def test_patch_file_has_30_params(self):
        self.assertEqual(len(load_patch_pairs(PATCH)), 30)

    def test_hash_matches_web_order(self):
        pairs = load_patch_pairs(PATCH)
        # 无补丁：环境哈希 = 默认配置哈希（评估器不带补丁）
        self.assertEqual(env_config_hash("boss"), eval_config_hash([]))
        # 有补丁：环境哈希 = 网页顺序（先写参数后缩放）、版本号未改的哈希；版本号 7 的哈希另不相同
        h_env = env_config_hash("boss", patch=PATCH)
        self.assertEqual(h_env, env_config_hash("student", patch=PATCH))
        self.assertEqual(h_env, eval_config_hash(pairs))
        h_v7 = eval_config_hash(pairs, patch_version=7)
        self.assertNotEqual(h_env, h_v7)
        self.assertNotEqual(h_env, env_config_hash("boss"))

    def test_hash_matches_other_fields(self):
        """非参考场地：先写参数后缩放，两侧仍一致。"""
        pairs = load_patch_pairs(PATCH)
        for field in ((650, 1063), (1280, 540)):
            self.assertEqual(env_config_hash("boss", field=field, patch=PATCH), eval_config_hash(pairs, field=field))

    def test_params_override_wins(self):
        pairs = load_patch_pairs(PATCH)
        d = dict(pairs)
        d["ring.cost"] = 30
        self.assertEqual(env_config_hash("boss", patch=PATCH, params={"ring.cost": 30}),
                         eval_config_hash(list(d.items())))


if __name__ == "__main__":
    unittest.main()
