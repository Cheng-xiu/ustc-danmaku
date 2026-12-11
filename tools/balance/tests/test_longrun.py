"""经济系统 v2 P0 长局评估器（tools/balance/longrun.py）的测试。

纯函数部分不需要构建产物；确定性用例需要 build/train-env/danmaku_eval.exe（含逐局 energy/rejected 字段），缺失时跳过。
"""
from __future__ import annotations

import os
import unittest

from tools.balance import longrun as lr
from tools.balance.tests.fixtures import EVAL_EXE


def _game(seed, ticks, kills, dead, acc=(1, 0, 2, 0), en=(35, 0, 26, 0)):
    return {"seed": seed, "tier": "t0", "proxy": "casual", "ticks": ticks, "kills": kills, "boss_dead": dead,
            "truncated": not dead, "gpa": lr.gpa_for_kills(kills), "boss_hits_taken": 0, "perk_picks": 0,
            "deployed": 0, "accepted": list(acc), "energy": list(en),
            "rejected": {r: [0, 0, 0, 0] for r in lr.REJECT_REASONS}}


class PureFunctions(unittest.TestCase):
    def test_gpa_threshold(self):
        self.assertEqual(lr.gpa_for_kills(124), 3.70)
        self.assertEqual(lr.gpa_for_kills(123), 3.69)

    def test_wilson_known_values(self):
        lo, hi = lr.wilson(5, 10)
        self.assertAlmostEqual(lo, 0.2366, places=4)
        self.assertAlmostEqual(hi, 0.7634, places=4)
        lo, hi = lr.wilson(0, 10)
        self.assertEqual(lo, 0.0)
        self.assertAlmostEqual(hi, 0.2775, places=4)

    def test_fnv_matches_tiers_json(self):
        # tier_specs 内部用 FNV-1a 对照 tiers.json 的 studentModelHash，不一致会退出
        specs = lr.tier_specs(["t0", "t1", "t2", "t3"])
        self.assertIsNone(specs[0].model)
        self.assertTrue(all(s.model and s.mix == 1000 for s in specs[1:]))

    def test_summarize_censored_p(self):
        games = [
            _game(1, 9000, 130, True),    # 死亡且 ≥124 → 已定达成
            _game(2, 36000, 150, False),  # 截断且 ≥124 → 已定达成（击倒只增不减，死亡前必然 ≥124）
            _game(3, 36000, 100, False),  # 截断且 <124 → 未决（删失，不算失败）
            _game(4, 6000, 40, True),     # 死亡且 <124 → 已定失败
        ]
        s = lr.summarize(games, 36000)
        g = s["p_gpa37"]
        self.assertEqual((g["reached"], g["failed"], g["undecided"], g["n"]), (2, 1, 1, 4))
        self.assertFalse(g["resolved"])
        self.assertAlmostEqual(g["bounds"]["lower"], 0.5)
        self.assertAlmostEqual(g["bounds"]["upper"], 0.75)
        self.assertEqual(g["bounds"]["wilson95_envelope"], [lr.wilson(2, 4)[0], lr.wilson(3, 4)[1]])
        self.assertEqual((g["decided_only"]["k"], g["decided_only"]["n"]), (2, 3))
        self.assertAlmostEqual(g["decided_only"]["p"], 2 / 3)
        self.assertEqual(g["decided_only"]["wilson95"], lr.wilson(2, 3))
        self.assertEqual(g["dead_within_cap_and_reach"]["k"], 1)  # 旧口径只是辅助量
        self.assertEqual(s["truncated"], 2)
        self.assertEqual(s["survival_sec"]["median"], (9000 + 36000) / 2 / 60)
        self.assertTrue(s["survival_sec"]["median_censored"])
        self.assertAlmostEqual(s["kills_per_min"], 420 / (87000 / 3600))
        self.assertAlmostEqual(s["patterns"]["ring"]["use_share"], 4 / 12)
        self.assertAlmostEqual(s["patterns"]["mine"]["energy_share"], 104 / 244)

    def test_truncated_reached_counts_toward_main_p(self):
        # 复现验收问题 1：截断时已 ≥124、无未决局的格子，主口径应为确定值（不只计 max_ticks 内死亡者）
        games = [_game(i, 36000, 130 + i, False) for i in range(1, 10)] + \
                [_game(10 + i, 20000, 140, True) for i in range(4)] + [_game(20 + i, 8000, 60, True) for i in range(3)]
        g = lr.summarize(games, 36000)["p_gpa37"]
        self.assertEqual((g["reached"], g["failed"], g["undecided"]), (13, 3, 0))
        self.assertTrue(g["resolved"])
        self.assertAlmostEqual(g["bounds"]["lower"], 13 / 16)
        self.assertAlmostEqual(g["bounds"]["upper"], 13 / 16)
        self.assertEqual(g["dead_within_cap_and_reach"]["k"], 4)
        table = lr.markdown_table({"cells": {"skilled": {"t0": lr.summarize(games, 36000)}},
                                   "by_proxy": {"skilled": lr.summarize(games, 36000)},
                                   "by_tier": {"t0": lr.summarize(games, 36000)},
                                   "all": lr.summarize(games, 36000)}, ["t0"], ["skilled"])
        self.assertIn("| 13/3/0 | 0.812（确定） |", table)

    def test_bad_end_state_rejected(self):
        g = _game(1, 36000, 10, False)
        g["boss_dead"] = True  # 同时死亡与截断 → 结束状态异常
        with self.assertRaises(SystemExit):
            lr.summarize([g], 36000)

    def test_v7_costs(self):
        params, info = lr.load_v7()
        self.assertEqual({p: float(info["costs"][p]) for p in lr.PATTERNS}, {"ring": 35, "course": 54, "mine": 13,
                                                                              "shower": 82})
        self.assertTrue(info["contract_sha16_match"])
        self.assertTrue(info["web_patch"]["params_equal"])


@unittest.skipUnless(os.path.isfile(EVAL_EXE), "需要 build/train-env/danmaku_eval.exe")
class Determinism(unittest.TestCase):
    def test_threads_1_vs_4_bitwise(self):
        params, info = lr.load_v7()
        for proxy, tier in (("nn_b1_07630", "t1"), ("casual", "t0")):
            self.assertTrue(lr.selftest(params, info["version"], lr.DEFAULT_EVAL_EXE, proxy=proxy, tier=tier),
                            "%s×%s 1 线程与 4 线程不一致" % (proxy, tier))


class BossModelArg(unittest.TestCase):
    """--boss-model NAME=PATH 的解析与校验（不需要构建产物）。"""

    def test_parse_ok_and_builtin_unchanged(self):
        sp = lr.parse_boss_model("p3c=" + lr.NN_BOSS_MODEL)
        self.assertEqual((sp.name, sp.kind, sp.model), ("p3c", "model", lr.NN_BOSS_MODEL))
        table = lr.proxy_table([sp])
        self.assertEqual(list(table), ["casual", "skilled", "nn_b1_07630", "p3c"])
        self.assertEqual(lr.ALL_PROXIES, ("casual", "skilled", "nn_b1_07630"))  # 内置三代理不变
        self.assertEqual(sp.to_eval(), lr.PROXIES["nn_b1_07630"].to_eval())     # 同一文件 → 同一 danmaku_eval 输入
        mi = lr.model_identity(lr.NN_BOSS_MODEL)
        self.assertEqual(mi["model_fnv1a32"], 3073173865)  # 与 training-log / danmaku_eval boss_model_hash 一致

    def test_parse_rejects(self):
        for bad in ("noequals", "nn_b1_07630=" + lr.NN_BOSS_MODEL, "casual=" + lr.NN_BOSS_MODEL,
                    "bad/name=" + lr.NN_BOSS_MODEL, "=" + lr.NN_BOSS_MODEL, "x=does/not/exist.udnn",
                    "x=" + lr.TIERS_JSON):  # 最后一个：文件存在但不是 UDNN
            with self.assertRaises(SystemExit, msg=bad):
                lr.parse_boss_model(bad)
        sp = lr.parse_boss_model("dup=" + lr.NN_BOSS_MODEL)
        with self.assertRaises(SystemExit):
            lr.proxy_table([sp, sp])

    def test_main_rejects_unknown_proxy(self):
        with self.assertRaises(SystemExit):
            lr.main(["--proxies", "nope", "--seeds", "1"])


@unittest.skipUnless(os.path.isfile(EVAL_EXE), "需要 build/train-env/danmaku_eval.exe")
class CustomBossModel(unittest.TestCase):
    """同一 .udnn 复制到别处、经 --boss-model 装入，与内置 nn_b1_07630 逐局记录逐位相同。"""

    SEEDS = [1, 2, 3, 4]

    def _copy(self, d):
        import shutil
        dst = os.path.join(d, "copy_of_b1.udnn")
        shutil.copyfile(lr.resolve(lr.NN_BOSS_MODEL), dst)
        return dst

    def test_run_cell_bitwise(self):
        import json
        import tempfile
        params, info = lr.load_v7()
        with tempfile.TemporaryDirectory() as d:
            spec = lr.parse_boss_model("b1copy=" + self._copy(d))
            for tier in ("t0", "t2"):
                ts = lr.tier_specs([tier])[0]
                a = lr.run_cell(params, info["version"], "nn_b1_07630", ts, self.SEEDS, lr.TEN_MIN_TICKS, 4,
                                lr.DEFAULT_EVAL_EXE)
                b = lr.run_cell(params, info["version"], "b1copy", ts, self.SEEDS, lr.TEN_MIN_TICKS, 4,
                                lr.DEFAULT_EVAL_EXE, spec=spec)
                ga = json.dumps([dict(g, proxy="") for g in a["games"]], sort_keys=True).encode("utf-8")
                gb = json.dumps([dict(g, proxy="") for g in b["games"]], sort_keys=True).encode("utf-8")
                self.assertEqual(ga, gb, tier)
                self.assertEqual(a["config_hash"], b["config_hash"])
                self.assertEqual(b["setup"]["boss_kind"], "model")
                self.assertEqual(a["setup"]["boss_model_hash"], b["setup"]["boss_model_hash"])
                self.assertEqual(b["setup"]["boss_model_hash"], 3073173865)
                sa = {k: v for k, v in a["setup"].items() if k != "boss_model"}
                sb = {k: v for k, v in b["setup"].items() if k != "boss_model"}
                self.assertEqual(sa, sb)
                self.assertEqual(lr.summarize(a["games"], lr.TEN_MIN_TICKS),
                                 lr.summarize(b["games"], lr.TEN_MIN_TICKS))

    def test_cli_end_to_end_bitwise(self):
        import json
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "out")
            rc = lr.main(["--boss-model", "b1copy=" + self._copy(d), "--proxies", "nn_b1_07630", "b1copy",
                          "--tiers", "t1", "--seeds", str(len(self.SEEDS)), "--threads", "4", "--out", out])
            self.assertEqual(rc, 0)
            with open(os.path.join(out, "raw", "nn_b1_07630", "t1.json"), encoding="utf-8") as f:
                a = json.load(f)
            with open(os.path.join(out, "raw", "b1copy", "t1.json"), encoding="utf-8") as f:
                b = json.load(f)
            self.assertEqual([dict(g, proxy="") for g in a["games"]], [dict(g, proxy="") for g in b["games"]])
            with open(os.path.join(out, "summary.json"), encoding="utf-8") as f:
                s = json.load(f)
            self.assertFalse(s["proxies"]["b1copy"]["builtin"])
            self.assertEqual(s["proxies"]["b1copy"]["model_sha256"], s["proxies"]["nn_b1_07630"]["model_sha256"])
            ca, cb = s["summary"]["cells"]["nn_b1_07630"]["t1"], s["summary"]["cells"]["b1copy"]["t1"]
            self.assertEqual(ca, cb)

    def test_selftest_custom(self):
        import tempfile
        params, info = lr.load_v7()
        with tempfile.TemporaryDirectory() as d:
            table = lr.proxy_table([lr.parse_boss_model("b1copy=" + self._copy(d))])
            self.assertTrue(lr.selftest(params, info["version"], lr.DEFAULT_EVAL_EXE, proxy="b1copy", tier="t1",
                                        n_seeds=4, table=table))


if __name__ == "__main__":
    unittest.main()
