"""玩具环境与 VecEnv 协议核对。"""
import unittest

import numpy as np

from tools.train import toy_env, udnn
from tools.train.vecenv import check_vecenv


class ToyEnvTests(unittest.TestCase):
    def test_protocol(self):
        env = toy_env.ToyDodgeVecEnv(8, seed=3)
        check_vecenv(env, seed=1, steps=200)  # 200 步会跨过全灭与自动重置路径

    def test_deterministic(self):
        def run():
            env = toy_env.ToyDodgeVecEnv(6, seed=0)
            obs = [env.reset(5)]
            rng = np.random.RandomState(9)
            for _ in range(60):
                obs.append(env.step(rng.randint(0, 9, size=(6, 8, 1)).astype(np.int32))[0])
            return np.stack(obs)
        self.assertTrue(np.array_equal(run(), run()))

    def test_alive_mask_and_dead_rewards(self):
        env = toy_env.ToyDodgeVecEnv(16, seed=0)
        obs = env.reset(2)
        alive = env.alive_mask()
        self.assertTrue(((alive.sum(1) >= 3) & (alive.sum(1) <= 8)).all())
        self.assertTrue((obs[~alive] == 0).all())
        saw_death = False
        for _ in range(100):
            a = np.full((16, 8, 1), 8, np.int32)
            obs, rew, dones, infos = env.step(a)
            self.assertTrue((rew[~alive] == 0).all())
            saw_death |= bool((rew == toy_env.DEATH_REWARD).any())
            alive = env.alive_mask()
        self.assertTrue(saw_death)

    def test_truncation_gives_final_obs(self):
        # 威胁追不上始终逃离的智能体并不保证，这里用脚本策略：朝远离最近威胁的方向走，
        # 只要出现 truncated，就必须同时带有 final_obs 与 final_alive。
        env = toy_env.ToyDodgeVecEnv(32, seed=0)
        obs = env.reset(1)
        seen = False
        for _ in range(toy_env.MAX_STEPS * 2):
            rel = obs[:, :, 2:4]  # 第一个威胁的相对位置
            ang = np.arctan2(-rel[..., 1], -rel[..., 0])
            act = (np.round(ang / (np.pi / 4)).astype(np.int64) % 8).astype(np.int32)[..., None]
            obs, rew, dones, infos = env.step(act)
            if infos["truncated"].any():
                seen = True
                self.assertIn("final_obs", infos)
                self.assertTrue(infos["final_alive"][infos["truncated"]].any())
        self.assertTrue(seen)

    def test_model_opponent(self):
        env = toy_env.ToyDodgeVecEnv(4, seed=0)
        m = udnn.random_model(1, toy_env.THREAT_OBS_DIM, [8], [9], seed=2)
        env.set_opponent(udnn.pack_udnn(m), env_mask=np.array([True, True, False, False]))
        check_vecenv(env, steps=30)
        self.assertIsNotNone(env._opp_models[0])
        self.assertIsNone(env._opp_models[3])
        bad = udnn.random_model(1, 5, [8], [9], seed=2)
        with self.assertRaises(ValueError):
            env.set_opponent(udnn.pack_udnn(bad))
        env.set_opponent(None)
        self.assertIsNone(env._opp_models[0])


if __name__ == "__main__":
    unittest.main()
