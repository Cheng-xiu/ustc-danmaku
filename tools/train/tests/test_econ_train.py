"""经济 v2 P3：训练环境对 econ.* 键（递增费）的固定覆盖与随机化（docs/final-sprint/economy-v2-p3-train.md）。

需要先构建含 econ.* 键的动态库：OUT=build/train-env-p3 bash tools/train/env/build.sh，
再以 DANMAKU_ENV_LIB=build/train-env-p3/danmaku_env.dll 运行（或默认 build/train-env 下的同源库）。
运行：.venv/Scripts/python.exe -m unittest tools.train.tests.test_econ_train
"""
import unittest

import numpy as np

from tools.train.danmaku_vec import (DEFAULT_RAND_TOKEN, MAX_RAND_KEYS, default_lib_path, default_rand_key_names,
                                     expand_rand_keys, load_lib, make_env, param_table)
from tools.train.tests.test_danmaku_env import HAVE_LIB, rollout

ECON_KEYS = ("econ.ring.escalation_permille", "econ.course.escalation_permille", "econ.mine.escalation_permille",
             "econ.shower.escalation_permille", "econ.cost_cap_margin_permille")
ECON40 = {k: 40 for k in ECON_KEYS[:4]}
ECON40["econ.cost_cap_margin_permille"] = 150


def _has_econ() -> bool:
    if not HAVE_LIB:
        return False
    return "econ.ring.escalation_permille" in param_table(load_lib())


@unittest.skipUnless(_has_econ(), "需要含 econ.* 键的动态库（%s）" % default_lib_path())
class EconTrainEnvTests(unittest.TestCase):
    def test_default_rand_keys_exclude_econ(self):
        names = default_rand_key_names()
        self.assertEqual(len(names), 40)  # 四招 36 键 + 4 个移速/弹速/回能
        self.assertFalse([k for k in names if k.startswith("econ.")])
        self.assertEqual(expand_rand_keys([DEFAULT_RAND_TOKEN, ECON_KEYS[0]]), names + [ECON_KEYS[0]])
        self.assertLessEqual(len(names) + len(ECON_KEYS), MAX_RAND_KEYS)

    def _roll(self, **kw):
        env = make_env("boss", 6, 0, threads=2, perks=True, max_ticks=3600, **kw)
        try:
            return rollout(env, 77, 650, act_seed=3)
        finally:
            env.close()

    def test_python_default_matches_c_default(self):
        """rand_keys=None（C 端默认键集）与 ["@default"]（Python 复写，不含 econ.*）逐位相同：若 C 端默认键集含
        econ.*，前者会随机化 α 而后者不会，轨迹必然不同。显式追加 econ 键后轨迹改变，说明随机化 econ 确实生效。"""
        a = self._roll(randomize=1.0, params=ECON40)
        b = self._roll(randomize=1.0, params=ECON40, rand_keys=[DEFAULT_RAND_TOKEN])
        c = self._roll(randomize=1.0, params=ECON40, rand_keys=[DEFAULT_RAND_TOKEN] + list(ECON_KEYS))
        for x, y in zip(a, b):
            self.assertEqual(x.tobytes(), y.tobytes())
        self.assertNotEqual(a[2].tobytes(), c[2].tobytes())

    def test_econ_override_zero_is_identity_and_nonzero_changes(self):
        base = self._roll(randomize=0.5)
        zero = self._roll(randomize=0.5, params={k: 0 for k in ECON_KEYS})
        for x, y in zip(base, zero):
            self.assertEqual(x.tobytes(), y.tobytes())
        hi = self._roll(randomize=0.5, params={k: 1000 for k in ECON_KEYS[:4]})
        self.assertNotEqual(base[2].tobytes(), hi[2].tobytes())

    def test_econ_override_bounds(self):
        with self.assertRaises(ValueError):
            make_env("boss", 1, 0, params={"econ.ring.escalation_permille": 1001})
        with self.assertRaises(ValueError):
            make_env("boss", 1, 0, params={"econ.cost_cap_margin_permille": 701})
        env = make_env("boss", 2, 0, params=ECON40, patch="docs/final-sprint/evidence/balance/v7/patch_v7.json",
                       randomize=0.5, rand_keys=[DEFAULT_RAND_TOKEN] + list(ECON_KEYS))
        self.assertEqual(env.config.rand_key_count, 45)
        self.assertEqual(env.feature_version, 1)
        self.assertEqual(env.obs_dim, 232)
        env.close()


if __name__ == "__main__":
    unittest.main()
