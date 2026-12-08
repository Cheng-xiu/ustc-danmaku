"""GAE 与逐样本朴素实现对照（含存活掩码、done、截断自举）。"""
import unittest

import numpy as np
import torch

from tools.train.ppo import compute_gae


def reference_gae(rew, val, alive, done, last_val, gamma, lam):
    T, N, A = rew.shape
    adv = np.zeros_like(rew)
    for n in range(N):
        for a in range(A):
            gae = 0.0
            for t in reversed(range(T)):
                nv = last_val[n, a] if t == T - 1 else val[t + 1, n, a]
                cont = (not done[t, n]) and alive[t + 1, n, a]
                delta = rew[t, n, a] + gamma * nv * cont - val[t, n, a]
                gae = delta + gamma * lam * cont * gae
                adv[t, n, a] = gae if alive[t, n, a] else 0.0
    return adv


class GaeTests(unittest.TestCase):
    def test_matches_reference(self):
        rng = np.random.RandomState(0)
        T, N, A = 17, 5, 4
        rew = rng.randn(T, N, A).astype(np.float32)
        val = rng.randn(T, N, A).astype(np.float32)
        alive = rng.rand(T + 1, N, A) > 0.3
        done = rng.rand(T, N) > 0.85
        last = rng.randn(N, A).astype(np.float32)
        adv, ret = compute_gae(torch.from_numpy(rew), torch.from_numpy(val), torch.from_numpy(alive),
                               torch.from_numpy(done), torch.from_numpy(last), 0.97, 0.9)
        ref = reference_gae(rew, val, alive, done, last, 0.97, 0.9)
        np.testing.assert_allclose(adv.numpy(), ref, atol=1e-5)
        np.testing.assert_allclose(ret.numpy(), ref + val, atol=1e-5)

    def test_single_agent_closed_form(self):
        # 无 done、一直存活：lam=1 时优势 = 折扣回报 + 自举 - V
        T = 4
        rew = torch.ones(T, 1, 1)
        val = torch.zeros(T, 1, 1)
        alive = torch.ones(T + 1, 1, 1, dtype=torch.bool)
        done = torch.zeros(T, 1, dtype=torch.bool)
        adv, _ = compute_gae(rew, val, alive, done, torch.full((1, 1), 2.0), 0.5, 1.0)
        expect0 = 1 + 0.5 + 0.25 + 0.125 + 0.0625 * 2.0
        self.assertAlmostEqual(float(adv[0, 0, 0]), expect0, places=5)

    def test_death_cuts_bootstrap(self):
        # 第 1 步后该槽死亡：第 1 步不得自举 V(t+1)，且第 2 步起优势为 0
        T = 3
        rew = torch.tensor([0.0, -1.0, 0.0]).reshape(T, 1, 1)
        val = torch.tensor([0.3, 0.2, 9.0]).reshape(T, 1, 1)
        alive = torch.tensor([True, True, False, False]).reshape(T + 1, 1, 1)
        done = torch.zeros(T, 1, dtype=torch.bool)
        adv, _ = compute_gae(rew, val, alive, done, torch.zeros(1, 1), 0.99, 0.95)
        self.assertAlmostEqual(float(adv[1, 0, 0]), -1.0 - 0.2, places=5)
        self.assertEqual(float(adv[2, 0, 0]), 0.0)


if __name__ == "__main__":
    unittest.main()
