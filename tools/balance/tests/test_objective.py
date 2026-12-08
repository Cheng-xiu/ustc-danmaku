"""目标函数各项与评估汇总的单元测试（不需要 C 构建产物）。"""
from __future__ import annotations

import json
import os
import tempfile
import unittest

import numpy as np

from tools.balance import objective as obj
from tools.balance.evaluate import aggregate, weighted_quantile
from tools.balance.tests.fixtures import settings, unit


class TestTerms(unittest.TestCase):
    def test_band_penalty(self):
        self.assertAlmostEqual(obj.band_penalty([0.25, 0.25, 0.25, 0.25], [0.15, 0.40]), 0.0)
        # 文档示例：0.54 + 0.11 + 0.14 + 0.15
        self.assertAlmostEqual(obj.band_penalty([0.94, 0.04, 0.01, 0.0], [0.15, 0.40]), 0.94)
        self.assertAlmostEqual(obj.band_penalty([0.15, 0.40, 0.30, 0.15], [0.15, 0.40]), 0.0)

    def test_coef_variation(self):
        self.assertAlmostEqual(obj.coef_variation([2, 2, 2, 2]), 0.0)
        self.assertAlmostEqual(obj.coef_variation([0, 0, 0, 0]), 1.0)
        self.assertAlmostEqual(obj.coef_variation([1, 3, 1, 3]), 0.5)

    def test_interval_penalty(self):
        self.assertEqual(obj.interval_penalty(120, 90, 180), 0.0)
        self.assertAlmostEqual(obj.interval_penalty(45, 90, 180), 0.5)
        self.assertAlmostEqual(obj.interval_penalty(270, 90, 180), 1.0)
        self.assertEqual(obj.interval_penalty(float("nan"), 0, 1), 1.0)

    def test_human_weight(self):
        self.assertEqual(obj.human_weight(0, 200), 0.0)
        self.assertAlmostEqual(obj.human_weight(50, 200), 0.25)
        self.assertEqual(obj.human_weight(1000, 200), 1.0)


class TestAggregate(unittest.TestCase):
    def test_weighted_quantile(self):
        self.assertAlmostEqual(weighted_quantile([1, 2, 3], [1, 1, 1], 0.5), 2.0)
        self.assertAlmostEqual(weighted_quantile([5], [2], 0.5), 5.0)
        self.assertAlmostEqual(weighted_quantile([1, 2, 3, 4], [1, 1, 1, 1], 0.5), 2.5)
        self.assertAlmostEqual(weighted_quantile([1, 3, 4], [2, 1, 1], 0.5), 2.0)  # 与 [1,1,3,4] 相同

    def test_multiplicity_equals_duplication(self):
        s = settings()
        u1 = unit(1, energy=(100, 50, 30, 20), kills=(2, 1, 1, 0), game_kills=12)
        u2 = unit(2, energy=(10, 90, 60, 40), kills=(1, 3, 0, 2), game_kills=25, ticks=6000, dead=True)
        a = aggregate([u1, u2], s, [2, 1])
        b = aggregate([u1, u1, u2], s)
        self.assertEqual(json.dumps(a, sort_keys=True), json.dumps(b, sort_keys=True))

    def test_shares_and_efficiency(self):
        s = settings()
        m = aggregate([unit(1, energy=(100, 100, 200, 0), kills=(1, 2, 2, 0))], s)
        p = m["tiers"]["t0"]["patterns"]
        self.assertAlmostEqual(p["ring"]["energy_share"], 0.25)
        self.assertAlmostEqual(p["mine"]["energy_share"], 0.5)
        self.assertAlmostEqual(p["course"]["kills_per_100_energy"], 2.0)
        self.assertEqual(p["shower"]["kills_per_100_energy"], 0.0)
        self.assertAlmostEqual(m["tiers"]["t0"]["kills_3min"]["median"], 20.0)
        self.assertAlmostEqual(m["tiers"]["t0"]["survival_sec"]["median"], 180.0)


class TestCompute(unittest.TestCase):
    def setUp(self):
        self.s = settings()
        self.m_bal = aggregate([unit(1, energy=(100, 100, 100, 100), kills=(1, 1, 1, 1), game_kills=20)], self.s)
        self.m_bad = aggregate([unit(1, energy=(940, 40, 10, 10), kills=(1, 4, 0, 0), game_kills=5)], self.s)

    def test_balanced_is_zero(self):
        r = obj.compute(self.m_bal, np.zeros(3), np.zeros(3), self.s)
        self.assertAlmostEqual(r["terms"]["share"], 0.0)
        self.assertAlmostEqual(r["terms"]["efficiency_cv"], 0.0)
        self.assertAlmostEqual(r["terms"]["difficulty"], 0.0)  # t0 击倒 20 在 [10,30]，t1 存活 180 在 [90,180]
        self.assertAlmostEqual(r["terms"]["reg_l1"], 0.0)
        self.assertAlmostEqual(r["terms"]["human"], 0.0)
        self.assertAlmostEqual(r["total"], 0.0)

    def test_terms_separate_and_weighted(self):
        x0 = np.array([0.5, 0.5, 0.5, 0.5])
        xd = np.array([0.5, 0.7, 0.3, 0.5])
        r = obj.compute(self.m_bad, xd, x0, self.s, {"weights": {"share": 2.0, "efficiency_cv": 0.0}})
        # 两档位相同：占比 (0.94,0.04,0.01,0.01) → 0.54+0.11+0.14+0.14
        self.assertAlmostEqual(r["terms"]["share"], 0.93, places=6)
        self.assertAlmostEqual(r["weighted"]["share"], 1.86, places=6)
        self.assertEqual(r["weighted"]["efficiency_cv"], 0.0)
        self.assertGreater(r["terms"]["efficiency_cv"], 0.5)
        # t0 击倒 5 < 10 → (10−5)/20 = 0.25；t1 无击倒目标、存活 180 在区间 → 0；平均 0.125
        self.assertAlmostEqual(r["terms"]["difficulty"], 0.125)
        self.assertAlmostEqual(r["terms"]["reg_l1"], 0.1)
        self.assertAlmostEqual(r["total"], sum(r["weighted"].values()))

    def test_tier_weights(self):
        s = settings([{"name": "t0", "model": None, "weight": 3.0}, {"name": "t1", "model": None, "weight": 1.0}])
        u = unit(1)
        u["tiers"]["t1"]["patterns"]["ring"]["energy_spent"] = 1000.0  # 只让 t1 失衡
        m = aggregate([u], s)
        r = obj.compute(m, np.zeros(1), np.zeros(1), s)
        t1_pen = obj.band_penalty(obj.tier_shares(m["tiers"]["t1"], "energy_share"), [0.15, 0.40])
        self.assertGreater(t1_pen, 0)
        self.assertAlmostEqual(r["terms"]["share"], 0.25 * t1_pen)

    def test_share_metric_list(self):
        # 能量占比均衡、次数占比失衡：单看能量占比为 0，两者平均时只计次数占比的一半
        m = aggregate([unit(1, energy=(100, 100, 100, 100), accepted=(20, 1, 1, 1))], self.s)
        r_e = obj.compute(m, np.zeros(1), np.zeros(1), self.s, {"share_metric": "energy_share"})
        r_u = obj.compute(m, np.zeros(1), np.zeros(1), self.s, {"share_metric": "use_share"})
        r_b = obj.compute(m, np.zeros(1), np.zeros(1), self.s, {"share_metric": ["energy_share", "use_share"]})
        self.assertAlmostEqual(r_e["terms"]["share"], 0.0)
        self.assertGreater(r_u["terms"]["share"], 0.5)
        self.assertAlmostEqual(r_b["terms"]["share"], 0.5 * r_u["terms"]["share"])
        with self.assertRaises(KeyError):
            obj.compute(m, np.zeros(1), np.zeros(1), self.s, {"share_metric": "bogus"})

    def test_unknown_target_rejected(self):
        s = settings([{"name": "t0", "model": None, "target": {"nonsense": [0, 1]}},
                      {"name": "t1", "model": None}])
        m = aggregate([unit(1)], s)
        with self.assertRaises(KeyError):
            obj.compute(m, np.zeros(1), np.zeros(1), s)

    def test_human_term(self):
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "human.json")
            # 服务器 /api/insight 形状：真人 mine 占比远高于 AI 基线
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"humanRuns": 100, "patternShare": {"skills": {"ring": 0.1, "course": 0.1, "mine": 0.7, "shower": 0.1},
                                                              "runsUsed": 100},
                           "bots": {"patternShare": {"skills": {"ring": 0.25, "course": 0.25, "mine": 0.25, "shower": 0.25}}}}, f)
            h = obj.load_human(p)
            self.assertEqual(h["n"], 100)
            base = [0.25, 0.25, 0.25, 0.25]
            r = obj.compute(self.m_bal, np.zeros(1), np.zeros(1), self.s, None, h, base)
            # 预测人类占比 = AI(0.25…) + (人类 − 基线) = (0.1,0.1,0.7,0.1) → 惩罚 0.05×3 + 0.30 = 0.45；权重 100/200
            self.assertAlmostEqual(r["terms"]["human"], 0.5 * 0.45)
            self.assertEqual(r["details"]["human"]["n"], 100)
            # 没有基线占比时为 0
            self.assertEqual(obj.compute(self.m_bal, np.zeros(1), np.zeros(1), self.s, None, h, None)["terms"]["human"], 0.0)

    def test_human_missing_or_bot_only(self):
        self.assertIsNone(obj.load_human(None))
        self.assertIsNone(obj.load_human("does/not/exist.json"))
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "bots.json")
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"humanRuns": 0, "patternShare": {"skills": {"ring": None, "course": None, "mine": None, "shower": None},
                                                            "runsUsed": 0},
                           "bots": {"patternShare": {"skills": {"ring": 0.3, "course": 0.2, "mine": 0.3, "shower": 0.2}}}}, f)
            self.assertIsNone(obj.load_human(p))  # 只有机器人数据时不得当作人类数据

    def test_human_provenance_required(self):
        """虚拟玩家数据不得进入人类项：单独存下的 bots 段、声明为 AI 的文件、来源不明的文件都报错。"""
        skills = {"ring": 0.3, "course": 0.2, "mine": 0.3, "shower": 0.2}
        bad = [
            # /api/insight 的 bots 段单独存成文件：形状与真人段相同，但没有 humanRuns
            {"players": 5, "runs": 300, "abandons": 0, "patternShare": {"skills": skills, "runsUsed": 300}, "personaShare": {}},
            {"n": 300, "shares": skills, "data_source": "AI virtual players (danmaku_eval), not human data"},
            {"n": 300, "shares": skills, "isBot": True},
            {"n": 300, "shares": skills},  # 来源不明
        ]
        with tempfile.TemporaryDirectory() as td:
            for i, d in enumerate(bad):
                p = os.path.join(td, "x%d.json" % i)
                with open(p, "w", encoding="utf-8") as f:
                    json.dump(d, f)
                with self.assertRaises(ValueError, msg=str(d)):
                    obj.load_human(p)
            good = [
                ({"n": 40, "shares": skills, "isBot": False}, 40),
                ({"runs": 50, "skills": skills, "data_source": "human players (isBot=false)"}, 50),
            ]
            for i, (d, n) in enumerate(good):
                p = os.path.join(td, "ok%d.json" % i)
                with open(p, "w", encoding="utf-8") as f:
                    json.dump(d, f)
                h = obj.load_human(p)
                self.assertEqual(h["n"], n)
                self.assertAlmostEqual(sum(h["shares"]), 1.0)


if __name__ == "__main__":
    unittest.main()
