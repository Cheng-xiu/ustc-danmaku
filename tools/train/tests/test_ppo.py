"""PPO 端到端：玩具环境学习、固定种子可复现、Boss 形状（多头 + 掩码）、联赛目录、UDNN1 导出。"""
import csv
import os
import tempfile
import unittest

import numpy as np

from tools.train import ppo, udnn


def run(extra, out):
    args = ppo.build_parser().parse_args(["--out-dir", out, "--print-every", "1000"] + extra)
    return ppo.train(args)


def read_rows(path):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


class BossBandit:
    """Boss 形状的单步老虎机：A=1，头 (9,5,16)，出招头屏蔽 2、4。
    奖励 = 出招为 1 时 +1；出招为 3 时 +0.5；aim==5 再 +0.5；每步都是一局。最优回报 1.5。"""
    role = "boss"
    head_dims = (9, 5, 16)
    max_agents = 1
    obs_dim = 3
    metric_names = ("hit",)
    supports_env_mask = False
    feature_version = 1

    def __init__(self, n, seed=0, **_):
        self.num_envs = n
        self.rng = np.random.RandomState(seed)
        self.violations = 0

    def _obs(self):
        return self.rng.uniform(-1, 1, (self.num_envs, 1, 3)).astype(np.float32)

    def reset(self, seed):
        self.rng = np.random.RandomState(seed)
        return self._obs()

    def alive_mask(self):
        return np.ones((self.num_envs, 1), bool)

    def action_mask(self):
        m = np.ones((self.num_envs, 1, 30), bool)
        m[..., 9 + 2] = False
        m[..., 9 + 4] = False
        return m

    def set_opponent(self, model, env_mask=None):
        pass

    def close(self):
        pass

    def step(self, a):
        s, aim = a[:, 0, 1], a[:, 0, 2]
        self.violations += int(((s == 2) | (s == 4)).sum())
        r = (s == 1) * 1.0 + (s == 3) * 0.5 + (aim == 5) * 0.5
        hit = (aim == 5).astype(np.float32)
        infos = {"metrics": {"hit": hit}, "truncated": np.zeros(self.num_envs, bool)}
        return self._obs(), r.astype(np.float32).reshape(-1, 1), np.ones(self.num_envs, bool), infos


class PpoTests(unittest.TestCase):
    def test_toy_learns_and_exports(self):
        with tempfile.TemporaryDirectory() as d:
            s = run(["--env", "toy", "--num-envs", "32", "--horizon", "64", "--total-steps", "150000",
                     "--eval-every", "10", "--eval-envs", "16", "--eval-episodes", "4"], d)
            self.assertGreater(s["eval_after"]["return"], s["eval_before"]["return"] + 0.1)
            self.assertLess(s["export_max_error"], 1e-5)
            m = udnn.read_udnn(os.path.join(d, "models", "student_last.udnn"))
            self.assertEqual((m.role, m.obs_dim, m.hidden, m.heads), (0, 16, [128, 128], [9]))
            rows = read_rows(os.path.join(d, "log.csv"))
            self.assertIn("eval_return", rows[0])
            self.assertTrue(os.path.exists(os.path.join(d, "ckpt", "last.pt")))

    def test_reproducible(self):
        outs = []
        for _ in range(2):
            with tempfile.TemporaryDirectory() as d:
                run(["--env", "toy", "--num-envs", "8", "--horizon", "16", "--total-steps", "2560",
                     "--eval-every", "5", "--eval-envs", "4", "--eval-episodes", "2", "--seed", "7"], d)
                rows = read_rows(os.path.join(d, "log.csv"))
                for r in rows:
                    r.pop("time_s"), r.pop("sps")
                with open(os.path.join(d, "models", "student_last.udnn"), "rb") as f:
                    outs.append((rows, f.read()))
        self.assertEqual(outs[0][0], outs[1][0])
        self.assertEqual(outs[0][1], outs[1][1])

    def test_boss_heads_and_mask(self):
        orig = ppo.make_env
        holder = {}

        def fake(name, role, n, seed, env_args):
            e = BossBandit(n, seed)
            holder.setdefault("train", e)
            return e
        ppo.make_env = fake
        try:
            with tempfile.TemporaryDirectory() as d:
                s = run(["--env", "toy", "--role", "boss", "--num-envs", "64", "--horizon", "8",
                         "--total-steps", "40000", "--eval-every", "20", "--eval-envs", "32",
                         "--eval-episodes", "8", "--lr", "1e-3", "--ent-coef", "0.001"], d)
                self.assertEqual(holder["train"].violations, 0)
                self.assertGreater(s["eval_after"]["return"], 1.3)
                m = udnn.read_udnn(os.path.join(d, "models", "boss_last.udnn"))
                self.assertEqual((m.role, m.heads), (1, [9, 5, 16]))
        finally:
            ppo.make_env = orig

    def test_dead_slot_obs_nan_is_harmless(self):
        """协议规定死亡槽 obs“内容无意义”：即使塞满 NaN，滚动、GAE 与截断自举也不能被污染。"""
        import torch
        from tools.train.toy_env import ToyDodgeVecEnv
        from tools.train.policy import ActorCritic

        class Poisoned:
            def __init__(self, inner):
                self.inner = inner

            def __getattr__(self, k):
                return getattr(self.inner, k)

            def _poison(self, obs, alive):
                obs = obs.copy()
                obs[~alive] = np.nan
                return obs

            def reset(self, seed):
                return self._poison(self.inner.reset(seed), self.inner.alive_mask())

            def step(self, a):
                obs, r, d, info = self.inner.step(a)
                if "final_obs" in info:
                    info["final_obs"] = self._poison(info["final_obs"], info["final_alive"])
                return self._poison(obs, self.inner.alive_mask()), r, d, info

        env = Poisoned(ToyDodgeVecEnv(16, seed=3))
        torch.manual_seed(0)
        pol = ActorCritic(env.obs_dim, env.head_dims, (32, 32))
        st = ppo.start_state(env, 3)
        roll, eps = ppo.collect_rollout(env, pol, st, 160, 0.99, 1.0, torch.device("cpu"))
        self.assertTrue(len(eps) > 0)
        for k in ("obs", "logp", "val", "rew", "last_val"):
            self.assertTrue(torch.isfinite(roll[k]).all().item(), k)
        adv, ret = ppo.compute_gae(roll["rew"], roll["val"], roll["alive"], roll["done"], roll["last_val"],
                                   0.99, 0.95)
        self.assertTrue(torch.isfinite(adv).all().item())
        self.assertTrue(torch.isfinite(ret).all().item())

    def test_league_dir_used(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as pool_dir:
            for i in range(2):
                with open(os.path.join(pool_dir, "boss_%02d.udnn" % i), "wb") as f:
                    f.write(udnn.pack_udnn(udnn.random_model(1, 4, [8], [9], seed=i)))
            run(["--env", "toy", "--num-envs", "8", "--horizon", "16", "--total-steps", "1280",
                 "--eval-every", "0", "--league-dir", pool_dir, "--script-prob", "0.2",
                 "--opp-refresh", "1", "--opp-groups", "2"], d)
            tags = "+".join(r["opponent"] for r in read_rows(os.path.join(d, "log.csv"))).split("+")
            self.assertTrue(any(t.startswith("boss_") for t in tags))


if __name__ == "__main__":
    unittest.main()
