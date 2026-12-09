"""任务 HK 遗留修复的测试：复用训练运行的补丁参数比较、push 冻结窗口、holdout 输出字段。"""
from __future__ import annotations

import datetime as dt
import os
import tempfile
import unittest

from tools.balance import holdout, push
from tools.balance import iterate_steps as its
from tools.balance.common import write_json
from tools.balance.iterate import Patch


class UsedEnvParams(unittest.TestCase):
    def test_patch_file_form(self):
        with tempfile.TemporaryDirectory() as td:
            pf = os.path.join(td, "patch_v7.json")
            write_json(pf, {"version": 7, "params": [["ring.cost", 35], ["wall.cost", 40.5]]})
            got = its.used_env_params({"patch": pf})
            self.assertEqual(got, {"ring.cost": 35.0, "wall.cost": 40.5})
            self.assertEqual(got, Patch(7, "p", [["ring.cost", 35], ["wall.cost", 40.5]]).values())
            self.assertNotEqual(got, Patch(7, "p", [["ring.cost", 36], ["wall.cost", 40.5]]).values())

    def test_params_form_and_merge_order(self):
        self.assertEqual(its.used_env_params({"params": [["a", 1], ["b", 2]]}), {"a": 1.0, "b": 2.0})
        self.assertEqual(its.used_env_params({"params": {"a": 1}}), {"a": 1.0})
        with tempfile.TemporaryDirectory() as td:
            pf = os.path.join(td, "p.json")
            write_json(pf, {"params": [["a", 1], ["b", 2]]})
            # 同键以显式 params 为准（与 danmaku_vec.merge_params 一致）
            self.assertEqual(its.used_env_params({"patch": pf, "params": [["b", 9], ["c", 3]]}),
                             {"a": 1.0, "b": 9.0, "c": 3.0})

    def test_empty_and_missing(self):
        self.assertEqual(its.used_env_params({}), {})
        self.assertEqual(its.used_env_params({"patch": "no/such/file.json"}), {})

    def test_check_reuse_params_warns_only_on_mismatch(self):
        with tempfile.TemporaryDirectory() as td:
            run = os.path.join(td, "run")
            os.makedirs(run)
            pf = os.path.join(td, "patch.json")
            write_json(pf, {"params": [["a", 1], ["b", 2]]})
            write_json(os.path.join(run, "config.used.json"), {"env_args": {"patch": pf}})
            logs: list = []

            class Ctx:
                k = 1
                log = staticmethod(logs.append)
            steps = its.RealSteps.__new__(its.RealSteps)
            steps._check_reuse_params(run, Patch(7, "p", [["a", 1], ["b", 2]]), Ctx)
            self.assertEqual(logs, [])
            steps._check_reuse_params(run, Patch(7, "p", [["a", 1], ["b", 3]]), Ctx)
            self.assertEqual(len(logs), 1)
            # params 形式
            write_json(os.path.join(run, "config.used.json"), {"env_args": {"params": [["a", 1], ["b", 2]]}})
            logs.clear()
            steps._check_reuse_params(run, Patch(7, "p", [["a", 1], ["b", 2]]), Ctx)
            self.assertEqual(logs, [])
            steps._check_reuse_params(run, Patch(7, "p", [["a", 2]]), Ctx)
            self.assertEqual(len(logs), 1)


class PushFreeze(unittest.TestCase):
    INSIDE = dt.datetime(2026, 12, 10, 20, 0)

    def test_outside_window_passes(self):
        for t in (dt.datetime(2026, 12, 10, 15, 59, 59), dt.datetime(2026, 12, 11, 2, 0), dt.datetime(2026, 12, 9, 12, 0)):
            self.assertIsNone(push.check_freeze(t))

    def test_inside_window_rejected(self):
        for t in (dt.datetime(2026, 12, 10, 16, 0), self.INSIDE, dt.datetime(2026, 12, 11, 1, 59, 59)):
            with self.assertRaises(SystemExit) as cm:
                push.check_freeze(t)
            self.assertIn("--allow-freeze", str(cm.exception))

    def test_allow_freeze_warns(self):
        w = push.check_freeze(self.INSIDE, allow=True)
        self.assertIn("警告", w)
        self.assertIn("!!!!", w)

    def test_shares_definition_with_iterate(self):
        from tools.balance import iterate as it
        self.assertIs(push.DEFAULT_FREEZE, it.DEFAULT_FREEZE)
        self.assertIs(push.is_frozen, it.is_frozen)


class HoldoutDoc(unittest.TestCase):
    def test_docstring_mentions_optimism(self):
        self.assertIn("乐观偏差", holdout.__doc__)
        self.assertIn("multiple_comparison_corrected", holdout.__doc__)


if __name__ == "__main__":
    unittest.main()
