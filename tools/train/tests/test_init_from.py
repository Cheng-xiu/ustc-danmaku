"""--init-from：从检查点热启动 Actor + Critic（结构须一致；优化器、更新号、学习率进度不恢复）。"""
import hashlib
import json
import os
import tempfile
import unittest

import torch

from tools.train import ppo
from tools.train.policy import ActorCritic


def run(extra, out):
    args = ppo.build_parser().parse_args(["--out-dir", out, "--print-every", "1000"] + extra)
    return ppo.train(args)


SMALL = ["--env", "toy", "--num-envs", "8", "--horizon", "16", "--eval-every", "0", "--torch-threads", "1",
         "--minibatches", "2", "--epochs", "2"]


class InitFromTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.src_dir = os.path.join(cls.tmp.name, "src")
        run(SMALL + ["--total-steps", str(8 * 16 * 3), "--ckpt-every", "3", "--seed", "5"], cls.src_dir)
        cls.src_ckpt = os.path.join(cls.src_dir, "ckpt", "ckpt_00003.pt")
        cls.src = torch.load(cls.src_ckpt, map_location="cpu", weights_only=False)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def _source_policy(self):
        p = ActorCritic(16, (9,), (128, 128))
        p.load_state_dict(self.src["policy"])
        return p

    def test_forward_bitwise_equal_after_load(self):
        torch.manual_seed(123)  # 与源不同的随机初始化，确保确实被覆盖
        p = ActorCritic(16, (9,), (128, 128))
        info = ppo.load_init_checkpoint(p, self.src_ckpt, torch.device("cpu"))
        ref = self._source_policy()
        obs = torch.rand(512, 16) * 4 - 2
        with torch.no_grad():
            for a, b in zip(p.logits(obs), ref.logits(obs)):
                self.assertTrue(torch.equal(a, b))
            self.assertTrue(torch.equal(p.value(obs), ref.value(obs)))
        for k, v in self.src["policy"].items():
            self.assertTrue(torch.equal(p.state_dict()[k], v), k)
        with open(os.path.join(self.src_dir, "models", "student_00003.udnn"), "rb") as f:
            self.assertEqual(p.to_udnn(0, 1), f.read())  # 导出的 UDNN1 与源检查点导出的逐字节相同
        with open(self.src_ckpt, "rb") as f:
            self.assertEqual(info["sha256"], hashlib.sha256(f.read()).hexdigest())
        self.assertEqual(info["source_update"], 3)

    def test_plain_state_dict_accepted(self):
        path = os.path.join(self.tmp.name, "sd.pt")
        torch.save(self.src["policy"], path)
        p = ActorCritic(16, (9,), (128, 128))
        info = ppo.load_init_checkpoint(p, path, torch.device("cpu"))
        self.assertNotIn("source_update", info)
        self.assertTrue(torch.equal(p.value_head.weight, self.src["policy"]["value_head.weight"]))

    def test_structure_mismatch_raises(self):
        with self.assertRaises(ValueError):
            ppo.load_init_checkpoint(ActorCritic(16, (9,), (64, 64)), self.src_ckpt, torch.device("cpu"))
        with self.assertRaises(ValueError):
            ppo.load_init_checkpoint(ActorCritic(16, (5,), (128, 128)), self.src_ckpt, torch.device("cpu"))
        sd = dict(self.src["policy"])
        sd.pop("value_head.bias")
        path = os.path.join(self.tmp.name, "missing.pt")
        torch.save({"policy": sd}, path)
        with self.assertRaises(ValueError):
            ppo.load_init_checkpoint(ActorCritic(16, (9,), (128, 128)), path, torch.device("cpu"))
        sd = dict(self.src["policy"])
        sd["extra.weight"] = torch.zeros(1)
        torch.save({"policy": sd}, path)
        with self.assertRaises(ValueError):
            ppo.load_init_checkpoint(ActorCritic(16, (9,), (128, 128)), path, torch.device("cpu"))

    def test_train_with_init_from_fresh_optimizer(self):
        """lr=0 时训练不改权重：新运行写出的检查点与源逐位一致；更新号从 1 起算，Adam 状态只含本次的步数。"""
        out = os.path.join(self.tmp.name, "dst")
        s = run(SMALL + ["--total-steps", str(8 * 16), "--ckpt-every", "1", "--seed", "9", "--lr", "0",
                         "--init-from", self.src_ckpt], out)
        self.assertEqual(s["init_from"]["source_update"], 3)
        with open(os.path.join(out, "init_from.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["sha256"], s["init_from"]["sha256"])
        ck = torch.load(os.path.join(out, "ckpt", "ckpt_00001.pt"), map_location="cpu", weights_only=False)
        self.assertEqual((ck["update"], ck["env_steps"]), (1, 8 * 16))
        for k, v in self.src["policy"].items():
            self.assertTrue(torch.equal(ck["policy"][k], v), k)
        # 优化器重新初始化：本次 1 次更新 × 2 epoch × 2–3 个小批 = 4–6 步；源已有 3 次更新（≥ 12 步）
        steps = {float(st["step"]) for st in ck["opt"]["state"].values()}
        src_steps = {float(st["step"]) for st in self.src["opt"]["state"].values()}
        self.assertEqual(len(steps), 1)
        self.assertTrue(4 <= max(steps) <= 6, steps)
        self.assertGreaterEqual(min(src_steps), 12)

    def test_init_from_and_init_udnn_exclusive(self):
        out = os.path.join(self.tmp.name, "both")
        with self.assertRaises(SystemExit):
            run(SMALL + ["--total-steps", "128", "--init-from", self.src_ckpt, "--init-udnn",
                         os.path.join(self.src_dir, "models", "student_00003.udnn")], out)


if __name__ == "__main__":
    unittest.main()
