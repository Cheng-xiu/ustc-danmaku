"""策略网络：掩码、logp 一致、UDNN1 导出与 numpy 前向对比（< 1e-5）。"""
import unittest

import numpy as np
import torch

from tools.train import udnn
from tools.train.policy import ActorCritic, export_max_error


class PolicyTests(unittest.TestCase):
    def setUp(self):
        torch.manual_seed(0)

    def test_mask_never_sampled(self):
        pol = ActorCritic(10, (9, 5, 16))
        obs = torch.randn(512, 10)
        mask = torch.ones(512, 30, dtype=torch.bool)
        mask[:, 9 + 2] = False
        mask[:, 9 + 4] = False
        for _ in range(5):
            act, _, _ = pol.act(obs, mask)
            self.assertFalse(((act[:, 1] == 2) | (act[:, 1] == 4)).any())

    def test_logp_matches_evaluate_and_entropy(self):
        pol = ActorCritic(6, (9, 5, 16))
        obs = torch.randn(32, 6)
        mask = torch.ones(32, 30, dtype=torch.bool)
        mask[:, 9 + 3] = False
        act, logp, val = pol.act(obs, mask)
        logp2, ent, val2 = pol.evaluate(obs, act, mask)
        self.assertTrue(torch.allclose(logp, logp2, atol=1e-5))
        self.assertTrue(torch.allclose(val, val2, atol=1e-6))
        # 初始近似均匀：熵 ≈ ln9 + ln4（一个动作被屏蔽）+ ln16
        self.assertAlmostEqual(float(ent.mean().detach()), np.log(9) + np.log(4) + np.log(16), delta=0.05)

    def test_deterministic_tie_takes_lowest_index(self):
        pol = ActorCritic(4, (9,))
        for h in pol.heads:
            torch.nn.init.zeros_(h.weight)
            torch.nn.init.zeros_(h.bias)
        act, _, _ = pol.act(torch.randn(3, 4), deterministic=True)
        self.assertTrue((act == 0).all())

    def test_export_matches_numpy(self):
        for heads, shared in [((9,), False), ((9, 5, 16), True)]:
            pol = ActorCritic(37, heads, (128, 128), shared)
            # 扰动权重，让 logits 幅度更接近训练后的真实情形
            with torch.no_grad():
                for p in pol.parameters():
                    p.add_(torch.randn_like(p) * 0.2)
            data = pol.to_udnn(role=1 if len(heads) > 1 else 0, feature_version=1)
            err = export_max_error(pol, data, n=512)
            self.assertLess(err, 1e-5)
            m = udnn.read_udnn(data)
            self.assertEqual((m.obs_dim, m.hidden, m.heads), (37, [128, 128], list(heads)))

    def test_load_actor_roundtrip(self):
        a = ActorCritic(12, (9,))
        b = ActorCritic(12, (9,))
        b.load_actor_from_udnn(a.to_udnn(0, 1))
        x = torch.randn(5, 12)
        for la, lb in zip(a.logits(x), b.logits(x)):
            self.assertTrue(torch.equal(la, lb))
        with self.assertRaises(ValueError):
            ActorCritic(13, (9,)).load_actor_from_udnn(a.to_udnn(0, 1))


if __name__ == "__main__":
    unittest.main()
