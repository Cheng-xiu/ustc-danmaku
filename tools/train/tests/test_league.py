"""对手池采样与分配。"""
import os
import tempfile
import unittest

import numpy as np

from tools.train import toy_env, udnn
from tools.train.league import OpponentPool, SCRIPT_TAG


def model_bytes(seed, role=1):
    return udnn.pack_udnn(udnn.random_model(role, 4, [8], [9], seed=seed))


class FakeEnv:
    def __init__(self, n, per_env):
        self.num_envs = n
        self.supports_env_mask = per_env
        self.calls = []

    def set_opponent(self, model, env_mask=None):
        self.calls.append((model, None if env_mask is None else env_mask.copy()))


class LeagueTests(unittest.TestCase):
    def test_empty_pool_is_script(self):
        pool = OpponentPool(expect_role=1)
        rng = np.random.RandomState(0)
        self.assertTrue(all(o.tag == SCRIPT_TAG for o in pool.sample(rng, 50)))

    def test_probabilities_and_recency(self):
        pool = OpponentPool(expect_role=1, script_prob=0.25, recency=1.0)
        for s in range(3):
            pool.add(model_bytes(s), "m%d" % s)
        p = pool.probabilities()
        self.assertAlmostEqual(p.sum(), 1.0)
        self.assertAlmostEqual(p[0], 0.25)
        self.assertTrue(p[1] < p[2] < p[3])
        rng = np.random.RandomState(1)
        picks = [o.tag for o in pool.sample(rng, 4000)]
        self.assertAlmostEqual(picks.count(SCRIPT_TAG) / 4000, 0.25, delta=0.03)
        self.assertGreater(picks.count("m2"), picks.count("m0"))

    def test_role_check_and_dedup_and_eviction(self):
        pool = OpponentPool(expect_role=1, max_size=2)
        with self.assertRaises(ValueError):
            pool.add(model_bytes(0, role=0))
        self.assertTrue(pool.add(model_bytes(1), "a"))
        self.assertFalse(pool.add(model_bytes(1), "a2"))
        pool.add(model_bytes(2), "b")
        pool.add(model_bytes(3), "c")
        self.assertEqual([e.tag for e in pool.entries], ["b", "c"])

    def test_load_dir_sorted(self):
        with tempfile.TemporaryDirectory() as d:
            for i in (2, 1, 3):
                with open(os.path.join(d, "boss_%02d.udnn" % i), "wb") as f:
                    f.write(model_bytes(i))
            pool = OpponentPool(expect_role=1)
            self.assertEqual(pool.load_dir(d), 3)
            self.assertEqual([e.tag for e in pool.entries], ["boss_01", "boss_02", "boss_03"])
            self.assertEqual(pool.load_dir(d), 0)

    def test_load_dir_eviction_is_stable(self):
        """目录文件数超过 max_size 时，被淘汰的旧文件不得在下次刷新时当作“最新”重新加入。"""
        with tempfile.TemporaryDirectory() as d:
            for i in range(5):
                with open(os.path.join(d, "boss_%02d.udnn" % i), "wb") as f:
                    f.write(model_bytes(i))
            pool = OpponentPool(expect_role=1, max_size=3)
            pool.load_dir(d)
            before = [e.tag for e in pool.entries]
            self.assertEqual(before, ["boss_02", "boss_03", "boss_04"])
            self.assertEqual(pool.load_dir(d), 0)
            self.assertEqual([e.tag for e in pool.entries], before)
            with open(os.path.join(d, "boss_05.udnn"), "wb") as f:
                f.write(model_bytes(5))
            self.assertEqual(pool.load_dir(d), 1)
            self.assertEqual([e.tag for e in pool.entries], ["boss_03", "boss_04", "boss_05"])

    def test_assign_groups_and_single(self):
        pool = OpponentPool(expect_role=1, script_prob=0.0)
        pool.add(model_bytes(5), "x")
        rng = np.random.RandomState(0)
        env = FakeEnv(8, True)
        tags = pool.assign(env, rng, groups=4)
        self.assertEqual(len(tags), 4)
        covered = np.zeros(8, int)
        for _, mask in env.calls:
            covered += mask
        self.assertTrue((covered == 1).all())
        env2 = FakeEnv(8, False)
        self.assertEqual(len(pool.assign(env2, rng, groups=4)), 1)
        self.assertIsNone(env2.calls[0][1])

    def test_assign_on_toy_env(self):
        pool = OpponentPool(expect_role=1, script_prob=0.5)
        pool.add(model_bytes(7), "t")
        env = toy_env.ToyDodgeVecEnv(8, seed=0)
        pool.assign(env, np.random.RandomState(3), groups=4)
        env.reset(0)
        env.step(np.zeros((8, 8, 1), np.int32))


if __name__ == "__main__":
    unittest.main()
