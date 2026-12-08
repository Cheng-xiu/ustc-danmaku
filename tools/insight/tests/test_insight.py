"""第三环工具的单元测试：ALS 收敛、k 选择、命名规则、遗憾计算、服务器参数读取、特征表。

运行：.venv/Scripts/python.exe -m unittest discover tools/insight/tests
"""
from __future__ import annotations

import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))

from tools.insight import als, cluster, features, simulate_bandit  # noqa: E402
from tools.insight.common import (PERSONA_FEATURES, band_score, load_persona_features,  # noqa: E402
                                  load_server_bandit_params, read_json, synthesize_reward, DEFAULT_PREFS)


class TestAls(unittest.TestCase):
    def test_converges_on_small_low_rank_matrix(self):
        rng = np.random.default_rng(1)
        Xt = rng.random((12, 2))
        Yt = rng.random((5, 2))
        P = np.clip(Xt @ Yt.T, 0, 1)
        C = 1 + 10 * np.ones_like(P)  # 全部观测
        X, Y, losses = als.implicit_als(P, C, factors=2, reg=1e-3, iters=200, seed=0, tol=0)
        # 交替最小二乘：每轮损失单调不增
        self.assertTrue(all(b <= a + 1e-9 for a, b in zip(losses, losses[1:])), losses[:5])
        self.assertLess(np.sqrt(np.mean((X @ Y.T - P) ** 2)), 0.02)

    def test_confidence_weights_observed_cells(self):
        # 只有一格被大量观测为 1，其余未观测（p=0, c=1）：该格预测应明显高于未观测格
        P = np.zeros((4, 3))
        P[0, 0] = 1
        C = np.ones((4, 3))
        C[0, 0] = 1 + 40
        X, Y, _ = als.implicit_als(P, C, factors=2, reg=0.1, iters=50, seed=0)
        S = X @ Y.T
        self.assertGreater(S[0, 0], 0.7)
        self.assertLess(abs(S[3, 2]), 0.2)

    def test_matrix_and_priors(self):
        rows = []
        for i in range(6):
            pid = f"p{i}"
            for g in range(4):
                tier = "t0" if g % 2 == 0 else "t2"
                cont = (tier == "t0") == (i < 3)
                rows.append({"runId": len(rows) + 1, "playerId": pid, "recipe": f"{tier}:{0 if tier == 't0' else 500}:standard",
                             "continued": cont})
        rows.append({"runId": 99, "playerId": "p0", "recipe": "t0:0:standard", "continued": None})  # 删失：不计
        players, recipes, N, K = als.build_matrix(rows)
        self.assertEqual(recipes, ["t0:0:standard", "t2:500:standard"])
        self.assertEqual(N.sum(), 24)
        P = np.divide(K, N, out=np.zeros_like(K), where=N > 0)
        X, Y, _ = als.implicit_als(P, 1 + 5 * N, factors=2, reg=0.05, iters=60, seed=0)
        persona_of = {p: ("甲" if int(p[1]) < 3 else "乙") for p in players}
        pri = als.priors_from_factors(players, recipes, X, Y, N, persona_of, s0=2, smax=8)
        self.assertEqual(set(pri), {"甲", "乙", "new"})
        mean = lambda ab: ab[0] / (ab[0] + ab[1])  # noqa: E731
        self.assertGreater(mean(pri["甲"]["t0:0"]), mean(pri["甲"]["t2:500"]))
        self.assertGreater(mean(pri["乙"]["t2:500"]), mean(pri["乙"]["t0:0"]))
        for arms in pri.values():
            for a, b in arms.values():
                self.assertTrue(0.01 <= a <= 10000 and 0.01 <= b <= 10000)


class TestCluster(unittest.TestCase):
    def test_choose_k_picks_true_cluster_count(self):
        rng = np.random.default_rng(0)
        centers = np.array([[0, 0], [8, 0], [0, 8], [8, 8]], dtype=float)
        Z = np.vstack([c + rng.normal(0, 0.5, (40, 2)) for c in centers])
        k, scores, _ = cluster.choose_k(Z, (3, 4, 5), seed=0)
        self.assertEqual(k, 4)
        self.assertEqual(set(scores), {3, 4, 5})

    def test_naming_rules(self):
        used = ["ringShare", "courseShare", "mineShare", "showerShare", "rejectRate", "meanNearestDist",
                "moveShare", "idleFullShare", "killsPerMin", "perkAttack", "perkSurvive", "perkEconomy"]
        z = np.zeros((4, len(used)))
        z[0, used.index("ringShare")] = 3          # 桃李专精
        z[1, used.index("meanNearestDist")] = 2.5  # 养生
        z[1, used.index("perkSurvive")] = 1
        z[2, used.index("courseShare")] = 2.5      # 控场
        z[3, used.index("meanNearestDist")] = -2   # 莽夫
        z[3, used.index("perkAttack")] = 2
        names = cluster.name_clusters(z, used)
        self.assertEqual(names, ["桃李专精型", "养生型", "控场型", "莽夫型"])
        self.assertEqual(len(set(names)), 4)

    def test_balanced_name_for_central_cluster(self):
        used = ["ringShare", "mineShare", "meanNearestDist"]
        z = np.array([[3, 0, 0], [0, 3, 0], [0.05, 0.0, -0.05]])
        self.assertEqual(cluster.name_clusters(z, used), ["桃李专精型", "金矿专精型", "均衡型"])

    def test_matched_accuracy_and_confusion(self):
        true = ["a"] * 5 + ["b"] * 5 + ["c"] * 2
        lab = np.array([0] * 5 + [1] * 4 + [0] + [1, 1])
        M = cluster.confusion(true, lab, ["a", "b", "c"], 2)
        self.assertEqual(M.tolist(), [[5, 0], [1, 4], [0, 2]])
        acc, pairs = cluster.matched_accuracy(M)
        self.assertAlmostEqual(acc, 9 / 12)
        self.assertEqual(sorted(pairs), [(0, 0), (1, 1)])
        self.assertAlmostEqual(cluster.purity(M), (5 + 4) / 12)  # 每簇多数：簇0 a=5，簇1 b=4

    def test_feature_matrix_drops_missing_and_constant(self):
        rows = [{"features": {"a": 1.0, "b": None, "c": 5.0, "d": float(i)}} for i in range(10)]
        rows[0]["features"]["a"] = None  # 缺失 10%：保留并用中位数填补
        rows[1]["features"]["a"] = 3.0
        X, used, notes = cluster.feature_matrix(rows, ["a", "b", "c", "d"], 0.2)
        self.assertEqual(used, ["a", "d"])
        self.assertIn("b", notes)
        self.assertIn("c", notes)
        self.assertFalse(np.isnan(X).any())


class TestBandit(unittest.TestCase):
    def setUp(self):
        self.prefs = read_json(DEFAULT_PREFS)
        self.server = load_server_bandit_params()

    def test_server_params_read_from_source(self):
        s = self.server
        self.assertEqual(s["prior"], [1.0, 1.0])
        self.assertEqual(s["targetDeathSec"], [90.0, 300.0])
        self.assertAlmostEqual(s["wBand"] + s["wContinue"], 1.0)
        self.assertEqual(s["restartWindowMs"], 60000)
        self.assertNotIn("fallback", s["source"].values(), s["source"])

    def test_reward_matches_server_formula(self):
        p = self.server
        self.assertEqual(synthesize_reward(True, 120, True, p), 0.0)
        self.assertAlmostEqual(synthesize_reward(False, 120, True, p), 1.0)
        self.assertAlmostEqual(synthesize_reward(False, 45, False, p), 0.6 * 0.5)
        self.assertAlmostEqual(band_score(450, [90, 300]), 0.5)
        self.assertEqual(band_score(None, [90, 300]), 0.0)

    def test_true_continue_prob(self):
        self.assertAlmostEqual(simulate_bandit.true_continue_prob(self.prefs, "brute", "t4"), 0.85)
        self.assertAlmostEqual(simulate_bandit.true_continue_prob(self.prefs, "brute", "t3"), 0.60)
        self.assertAlmostEqual(simulate_bandit.true_continue_prob(self.prefs, "brute", "t0"), 0.05)

    def test_regret_zero_for_oracle_and_positive_for_random(self):
        arms = simulate_bandit.DEFAULT_ARMS
        env = simulate_bandit.Environment(self.prefs, arms, "continue", self.server)
        kd = {p: {p: 1.0} for p in env.personas}
        mix = {p: {p: 1 / len(env.personas)} for p in env.personas}
        oracle = simulate_bandit.simulate(env, lambda: simulate_bandit.FixedBestPerKey(arms, env, mix), 200, 0, kd)
        self.assertEqual(oracle[-1], 0.0)
        rnd = simulate_bandit.simulate(env, lambda: simulate_bandit.RandomPolicy(arms), 200, 0, kd)
        self.assertTrue(np.all(np.diff(rnd) >= -1e-12))  # 累计遗憾单调不减
        # 随机策略的期望每轮遗憾 = 平均（最佳 − 平均臂）
        per = np.mean([env.best[p] - np.mean(list(env.expected[p].values())) for p in env.personas])
        self.assertAlmostEqual(rnd[-1] / 200, per, delta=0.08)

    def test_thompson_beats_random_and_sublinear(self):
        arms = simulate_bandit.DEFAULT_ARMS
        env = simulate_bandit.Environment(self.prefs, arms, "continue", self.server)
        kd = {p: {p: 1.0} for p in env.personas}
        ts = np.mean([simulate_bandit.simulate(env, lambda: simulate_bandit.ThompsonPolicy(arms), 1500, s, kd) for s in range(3)], 0)
        rnd = np.mean([simulate_bandit.simulate(env, lambda: simulate_bandit.RandomPolicy(arms), 1500, s, kd) for s in range(3)], 0)
        self.assertLess(ts[-1], 0.5 * rnd[-1])
        first, last = ts[499] - ts[0], ts[-1] - ts[-500]
        self.assertLess(last, first)  # 斜率在下降

    def test_summarize_curves(self):
        R = np.cumsum(np.ones((4, 100)), axis=1)
        s = simulate_bandit.summarize_curves({"x": R}, 100, points=10)
        self.assertEqual(s["policies"]["x"]["finalMean"], 100.0)
        self.assertEqual(len(s["policies"]["x"]["mean"]), len(s["rounds"]))


class TestFeatures(unittest.TestCase):
    def test_persona_features_match_server(self):
        self.assertEqual(load_persona_features(), PERSONA_FEATURES)

    def test_continued_label_from_next_run(self):
        def run(rid, pid, end, restarted, bot=True):
            return {"runId": rid, "playerId": pid, "isBot": bot, "mode": "standard", "outcome": "abandon",
                    "kills": 0, "ticks": 600, "features": {"ringShare": 0.5}, "recipe": {"tier": "t1", "mix": 250},
                    "botMeta": {"persona": "brute"} if bot else None,
                    "session": {"lastEndAt": end, "restartedWithin60s": restarted, "source": "run"}, "createdAt": rid}
        export = [run(2, "a", 2000, True), run(1, "a", 1000, None), run(3, "a", 9000, False), run(4, "h", 5, None, bot=False)]
        rows = features.build_rows(export)
        by = {r["runId"]: r for r in rows}
        self.assertTrue(by[1]["continued"])      # 下一局（run 2）60 秒内再开
        self.assertFalse(by[2]["continued"])     # 下一局（run 3）没有
        self.assertIsNone(by[3]["continued"])    # 最后一局删失
        self.assertEqual(by[1]["recipe"], "t1:250:standard")
        t = features.split_tables(rows)
        self.assertEqual([r["runId"] for r in t["human"]], [4])
        self.assertIsNone(t["human"][0]["persona"])
        self.assertEqual(len(t["bot"]), 3)

    def test_player_latest_snapshot_is_censored(self):
        # 旧局没有本局快照时导出退回玩家当前状态（source 'player_latest'），不能当成下一局的“60 秒内再开”
        def run(rid, end, restarted, source):
            return {"runId": rid, "playerId": "h", "isBot": False, "mode": "standard", "outcome": "abandon",
                    "kills": 0, "ticks": 600, "features": {}, "recipe": {"tier": "t0", "mix": 0}, "botMeta": None,
                    "session": {"lastEndAt": end, "restartedWithin60s": restarted, "source": source}, "createdAt": rid}
        rows = features.build_rows([run(1, 10, True, "player_latest"), run(2, 10, True, "player_latest"),
                                    run(3, 20, True, "run")])
        by = {r["runId"]: r for r in rows}
        self.assertIsNone(by[1]["continued"])    # 下一局只有 player_latest：删失
        self.assertTrue(by[2]["continued"])      # 下一局（run 3）有本局快照
        self.assertIsNone(by[3]["continued"])


if __name__ == "__main__":
    unittest.main()
