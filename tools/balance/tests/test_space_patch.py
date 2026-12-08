"""搜索空间与补丁：解码只落在调参区间（从而在硬边界内），补丁 JSON 与参数表一致。"""
from __future__ import annotations

import json
import os
import tempfile
import unittest

import numpy as np

from tools.balance import make_patch
from tools.balance.common import write_json
from tools.balance.evaluate import aggregate
from tools.balance.space import DEFAULT_KEYS, SearchSpace, load_param_table, select_keys, snap_value
from tools.balance.tests.fixtures import SIM, settings, synthetic_table, unit


def in_tune(info, v):
    """调参区间按 float32 语义比较（容差 1e-6，0.15 等于 0.150000006）；硬边界按 double 严格比较（服务器这样校验）。"""
    tol = 1e-6 * max(1.0, abs(v))
    return info["tune_min"] - tol <= v <= info["tune_max"] + tol and info["hard_min"] <= v <= info["hard_max"]


class TestSpaceSynthetic(unittest.TestCase):
    def setUp(self):
        self.table = synthetic_table()
        self.keys = [p["key"] for p in self.table["params"] if p["key"] != "boss.hp"]
        self.sp = SearchSpace(self.table, self.keys, {})

    def test_x0_is_default_and_decodes_back(self):
        d = self.sp.decode(self.sp.x0())
        for k in self.keys:
            self.assertEqual(d[k], self.sp.base_value(k), k)
        self.assertEqual(self.sp.full_params(self.sp.x0()), {})

    def test_random_decode_within_bounds(self):
        rng = np.random.RandomState(0)
        for _ in range(2000):
            x = rng.uniform(-0.3, 1.3, self.sp.dim)  # 越界的 x 也必须被夹回
            d = self.sp.decode(x)
            for k, v in d.items():
                info = self.sp.by_key[k]
                self.assertTrue(in_tune(info, v), (k, v))
                if info["is_int"]:
                    self.assertEqual(v, int(v))

    def test_float32_edge(self):
        info = self.sp.by_key["ring.wave_interval_sec"]
        hi = snap_value(info, 0.449999988)
        lo = snap_value(info, 0.1)
        self.assertLessEqual(hi, 0.449999988)  # 不能写出 0.45（double 比较下超出硬边界）
        self.assertGreaterEqual(lo, 0.150000006)
        self.assertTrue(in_tune(info, hi) and in_tune(info, lo))

    def test_extremes(self):
        for v in (0.0, 1.0):
            d = self.sp.decode(np.full(self.sp.dim, v))
            for k, val in d.items():
                self.assertTrue(in_tune(self.sp.by_key[k], val), (k, val))

    def test_deadzone(self):
        sp = SearchSpace(self.table, self.keys, {}, deadzone=0.1)
        x = sp.x0() + 0.09
        self.assertEqual(sp.full_params(x), {})
        x2 = sp.x0().copy()
        x2[0] += 0.3
        self.assertEqual(list(sp.full_params(x2).keys()), [self.keys[0]])

    def test_base_patch_carried(self):
        sp = SearchSpace(self.table, ["ring.cost"], {"boss.hp": 8.0})
        self.assertEqual(sp.full_params(sp.x0()), {"boss.hp": 8})

    def test_select_keys(self):
        self.assertEqual(select_keys(self.table, ["ring.*"]), ["ring.cost", "ring.wave_interval_sec", "ring.bullet_speed"])
        with self.assertRaises(KeyError):
            select_keys(self.table, ["no.such.key"])

    def test_validate_patch_params(self):
        t = self.table
        self.assertEqual(make_patch.validate_patch_params([["ring.cost", 20], ["boss.hp", 8]], t, ["ring.cost"]), [])
        probs = make_patch.validate_patch_params(
            [["ring.cost", 20], ["ring.cost", 21], ["nope", 1], ["boss.hp", 30], ["ring.bullet_speed", 500], ["course.cost", 40.5]],
            t, ["ring.bullet_speed"])
        text = "\n".join(probs)
        for frag in ("键重复", "未知键", "boss.hp=30 超出硬边界", "ring.bullet_speed=500 超出调参区间", "不是整数"):
            self.assertIn(frag, text)


@unittest.skipUnless(os.path.isfile(SIM), "需要 build/native/sim.exe")
class TestRealTable(unittest.TestCase):
    def test_default_space(self):
        table = load_param_table()
        keys = select_keys(table, None)
        self.assertEqual(len(keys), len(DEFAULT_KEYS))
        self.assertTrue(20 <= len(keys) - 12 <= 30)
        sp = SearchSpace(table, keys, {})
        self.assertEqual(sp.full_params(sp.x0()), {})
        rng = np.random.RandomState(1)
        for _ in range(500):
            params = sp.full_params(rng.uniform(0, 1, sp.dim))
            self.assertEqual(make_patch.validate_patch_params([[k, v] for k, v in params.items()], table, keys), [])


class TestMakePatchEndToEnd(unittest.TestCase):
    """用合成评估单元伪造一个运行目录，跑 make_patch.main，检查产物。"""

    def test_patch_files(self):
        table = synthetic_table()
        keys = ["ring.cost", "ring.wave_interval_sec", "mine.spawn_safety_radius", "perk.kill_refund.magnitude"]
        sp = SearchSpace(table, keys, {})
        s = settings()
        x = sp.x0().copy()
        x[0], x[1], x[2], x[3] = 0.1, 1.0, 0.9, 0.2
        params = sp.full_params(x)
        m0 = aggregate([unit(1, energy=(50, 100, 800, 50)), unit(2, energy=(60, 100, 700, 40))], s)
        m1 = aggregate([unit(1, energy=(200, 300, 350, 150)), unit(2, energy=(250, 250, 300, 200))], s)

        def point(m):
            return {"objective.total": 1.0, "objective.share": 0.5, "overall.%s.energy_share" % "ring":
                    m["overall"]["patterns"]["ring"]["energy_share"],
                    **{"overall.%s.energy_share" % p: m["overall"]["patterns"][p]["energy_share"]
                       for p in ("ring", "course", "mine", "shower")}}

        p0, p1 = point(m0), point(m1)
        p1["objective.total"], p1["objective.share"] = 0.6, 0.2
        ci = {k: [v * 0.9, v * 1.1] for k, v in p1.items()}
        delta = {k: {"point": p1[k] - p0[k], "ci95": [p1[k] - p0[k] - 0.05, p1[k] - p0[k] + 0.05]} for k in p1}
        hold = {
            "data_source": "test", "holdout_seeds": {"first": 9, "count": 2}, "search_seeds": [1, 2],
            "bootstrap": {"B": 10}, "eval": s.describe(),
            "objective_config": {"share_band": [0.15, 0.40], "human_n_full": 200},
            "human": None, "base_patch": {"version": 6, "name": "默认", "params": []},
            "candidates": [
                {"label": "baseline", "params": {}, "metrics": m0, "point": p0, "ci95": ci,
                 "objective": {"terms": {"share": 0.5}}, "delta_vs_baseline": {k: {"point": 0, "ci95": [0, 0]} for k in p0}},
                {"label": "rank1", "params": params, "metrics": m1, "point": p1, "ci95": ci,
                 "objective": {"terms": {"share": 0.2}}, "delta_vs_baseline": delta, "search_total": 0.55},
            ],
            "final": {"label": "rank1", "significant": True, "reason": "test"},
        }
        with tempfile.TemporaryDirectory() as td:
            write_json(os.path.join(td, "holdout.json"), hold)
            write_json(os.path.join(td, "param_table.json"), table)
            write_json(os.path.join(td, "space.json"), {"keys": keys})
            write_json(os.path.join(td, "config.used.json"), {"search": {"popsize": 4}})
            self.assertEqual(make_patch.main(["--run", td]), 0)
            out = os.path.join(td, "patch")
            with open(os.path.join(out, "patch_v7.json"), encoding="utf-8") as f:
                patch = json.load(f)
            self.assertEqual(patch["version"], 7)
            self.assertEqual(patch["name"], "教学改革第 1 版")
            self.assertEqual(set(patch), {"version", "name", "notes", "params", "evidence", "source"})
            # 补丁与参数表一致：键存在、在调参区间与硬边界内、整数键为整数、无重复、与默认不同
            self.assertEqual(make_patch.validate_patch_params(patch["params"], table, keys), [])
            by = {p["key"]: p for p in table["params"]}
            self.assertEqual({k for k, _ in patch["params"]}, set(params))
            for k, v in patch["params"]:
                self.assertNotAlmostEqual(v, by[k]["default"])
            self.assertIn("桃李苑费用 25→", patch["notes"])
            self.assertLessEqual(len(patch["notes"]), make_patch.MAX_NOTES)
            for name in ("evidence_v7.json", "diff_v7.md", "changelog_v7.md"):
                self.assertTrue(os.path.isfile(os.path.join(out, name)), name)
            # 已存在相同版本号的基线时拒绝
            hold["base_patch"]["version"] = 7
            write_json(os.path.join(td, "holdout.json"), hold)
            with self.assertRaises(SystemExit):
                make_patch.main(["--run", td, "--version", "7"])
            # 留出没有选定候选时拒绝
            hold["base_patch"]["version"] = 6
            hold["final"] = {"label": None, "significant": False, "reason": "none"}
            write_json(os.path.join(td, "holdout.json"), hold)
            with self.assertRaises(SystemExit):
                make_patch.main(["--run", td])


if __name__ == "__main__":
    unittest.main()
