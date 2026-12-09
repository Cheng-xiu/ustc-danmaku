"""评审修复（ITER 修复轮）的回归测试：逐档位收敛、样本闸门、Bonferroni、振荡/回退、重复发布、冻结、检查点、PID。全部用假实现。"""
from __future__ import annotations

import datetime as dt
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
from test_iterate import (BALANCED, BAND, SIG, SKEWED, TIERS, FakeShipper, FakeSteps, RunnerTests,  # noqa: E402
                          ev, it, mk_metrics)
from tools.balance import iterate_steps as its  # noqa: E402
from tools.balance.common import PATTERNS, read_json, write_json  # noqa: E402
from tools.balance.tests.fixtures import synthetic_table  # noqa: E402


def two_tier_metrics(e0, e1) -> dict:
    """t0、t1 档位占比不同的合成指标；overall 取两档平均（模拟加权平均掩盖互补失衡）。"""
    def tier(e):
        return {"patterns": {p: {"energy_share": e[i], "use_share": e[i], "kills_per_100_energy": 1.0}
                             for i, p in enumerate(PATTERNS)},
                "kills_per_min": 15.0, "survival_sec": {"median": 120.0}, "boss_dead_rate": 0.1, "reject_rate": 0.0}
    avg = [(a + b) / 2 for a, b in zip(e0, e1)]
    return {"tiers": {"t0": tier(e0), "t1": tier(e1)},
            "overall": {"patterns": {p: {"energy_share": avg[i], "use_share": avg[i]} for i, p in enumerate(PATTERNS)}}}


class PerTierConvergence(unittest.TestCase):
    def test_complementary_imbalance_is_not_converged(self):
        m = two_tier_metrics((0.5, 0.5, 0.0, 0.0), (0.0, 0.0, 0.5, 0.5))
        self.assertTrue(it.overall_share_check(m, BAND)["ok"])               # 加权平均确实被骗过
        c = it.check_convergence(m, mk_metrics(BALANCED), TIERS, BAND)
        self.assertFalse(c["converged"])
        self.assertFalse(c["shares"]["ok"])
        self.assertTrue(c["shares"]["overall_ok"])
        self.assertEqual({t: v["ok"] for t, v in c["shares"]["by_tier"].items()}, {"t0": False, "t1": False})
        self.assertGreater(it.imbalance_index(m, TIERS, BAND), 0.4)

    def test_sample_gate(self):
        good = {"nn_by_tier": {"t0": 40, "t1": 40}}
        run = lambda d, n=16, **k: it.check_convergence(mk_metrics(BALANCED), mk_metrics(BALANCED), TIERS, BAND, d, n, **k)
        self.assertTrue(run(good)["converged"])
        low = run({"nn_by_tier": {"t0": 40, "t1": 3}})
        self.assertFalse(low["converged"])
        self.assertEqual(low["samples"]["insufficient"], ["t1"])
        self.assertFalse(run(None)["converged"])                              # 没提供也算样本不足
        self.assertTrue(run(None, 0)["converged"])                            # 阈值 0 = 关闭闸门

    def test_env_rand_must_also_be_in_band(self):
        er_ok = {"t2": {"games": 32, "distinct_games": 30, "energy_share": dict(zip(PATTERNS, BALANCED)),
                        "use_share": dict(zip(PATTERNS, BALANCED))}}
        bad = {"t2": dict(er_ok["t2"], energy_share=dict(zip(PATTERNS, (0.02, 0.9, 0.02, 0.06))))}
        few = {"t2": dict(er_ok["t2"], distinct_games=2)}
        good = {"nn_by_tier": {"t0": 40, "t1": 40}}
        f = lambda er, req=True: it.check_convergence(mk_metrics(BALANCED), mk_metrics(BALANCED), TIERS, BAND, good, 16, er, req)
        self.assertTrue(f(er_ok)["converged"])
        self.assertFalse(f(bad)["converged"])
        self.assertFalse(f(few)["converged"])
        self.assertTrue(f(bad, False)["converged"])                           # require_env_rand=False 只记录

    def test_degenerate_tier_never_converges(self):
        m = mk_metrics((0.0, 0.0, 0.0, 0.0))
        c = it.check_convergence(m, mk_metrics(BALANCED), TIERS, BAND)
        self.assertTrue(c["degenerate"])
        self.assertFalse(c["converged"])


class Bonferroni(unittest.TestCase):
    HO = {"label": "rank1", "point_delta": -0.1, "ci95": [-0.19, -0.01], "n_candidates": 3}

    def test_borderline_rejected_with_correction(self):
        self.assertTrue(it.accept_decision(self.HO, False)[0])
        ok, why = it.accept_decision(self.HO, True)
        self.assertFalse(ok)
        self.assertIn("Bonferroni", why)

    def test_strong_effect_survives_and_single_candidate_unchanged(self):
        self.assertTrue(it.accept_decision({"label": "r", "point_delta": -0.3, "ci95": [-0.4, -0.2], "n_candidates": 3}, True)[0])
        self.assertTrue(it.accept_decision(dict(self.HO, n_candidates=1), True)[0])


class Oscillation(unittest.TestCase):
    def test_function(self):
        a, b, c = {"x": 10, "y": 10, "z": 10}, {"x": 20, "y": 20, "z": 20}, {"x": 10, "y": 10, "z": 10}
        self.assertTrue(it.oscillating([a, b, c]))
        self.assertFalse(it.oscillating([a, b, {"x": 30, "y": 30, "z": 30}]))
        self.assertFalse(it.oscillating([a, b]))
        self.assertFalse(it.oscillating([{"x": 1}, {"x": 2}, {"x": 1}]))      # 被调整的键太少


class OscSteps(FakeSteps):
    VALS = {7: 10, 8: 20, 9: 10}

    def make_patch(self, ctx, search, holdout, version):
        d = super().make_patch(ctx, search, holdout, version)
        d["params"] = [[k, self.VALS.get(version, 10)] for k in ("ring.cost", "course.cost", "shower.cost")]
        return d


class RunnerReviewTests(RunnerTests):
    __test__ = True

    def test_runner_stops_on_oscillation(self):
        cfg = it.deep_merge(self.cfg, {"max_rounds": 6})
        evs = [ev(SKEWED), ev((0.05, 0.8, 0.05, 0.1)), ev((0.1, 0.6, 0.15, 0.15)), ev((0.12, 0.5, 0.18, 0.2))]
        fin = self.runner(OscSteps(self.tmp, evs, [SIG, SIG, SIG]), cfg).run()
        self.assertEqual(fin["stop_reason"], "oscillating")
        self.assertEqual(fin["rounds_run"], 4)

    def test_best_round_rollback_instead_of_last(self):
        cfg = it.deep_merge(self.cfg, {"max_rounds": 3})
        evs = [ev(SKEWED), ev((0.1, 0.5, 0.2, 0.2)), ev((0.02, 0.9, 0.02, 0.06))]
        st = FakeSteps(self.tmp, evs, [SIG, SIG])
        fin = self.runner(st, cfg).run()
        self.assertEqual(fin["stop_reason"], "max_rounds")
        self.assertEqual(fin["best_round"], 2)
        self.assertEqual(fin["rolled_back_from_round"], 3)
        self.assertEqual(fin["final_patch"]["version"], 7)
        self.assertTrue(fin["final_patch"]["path"].replace("\\", "/").endswith("round-01/patch_out.json"))

    def test_degenerate_round_not_chosen_as_best(self):
        cfg = it.deep_merge(self.cfg, {"max_rounds": 2})
        evs = [ev(SKEWED), ev((0.0, 0.0, 0.0, 0.0))]
        fin = self.runner(FakeSteps(self.tmp, evs, [SIG]), cfg).run()
        self.assertEqual(fin["best_round"], 1)
        self.assertEqual(fin["final_patch"]["version"], 6)
        self.assertIsNone(fin["imbalance_nn_by_round"]["2"] if "2" in fin["imbalance_nn_by_round"] else fin["imbalance_nn_by_round"][2])

    def test_insufficient_distinct_blocks_convergence_in_runner(self):
        e = ev(BALANCED)
        e["distinct_games"] = {"nn_by_tier": {"t0": 2, "t1": 2}}
        cfg = it.deep_merge(self.cfg, {"max_rounds": 1})
        fin = self.runner(FakeSteps(self.tmp, [e]), cfg).run()
        self.assertEqual(fin["stop_reason"], "max_rounds")
        s = read_json(os.path.join(self.out, "round-01", "summary.json"))
        self.assertEqual(s["eval"]["samples"]["insufficient"], ["t0", "t1"])

    def test_bonferroni_blocks_borderline_in_runner(self):
        ho = {"label": "rank1", "significant": True, "point_delta": -0.1, "ci95": [-0.19, -0.01], "n_candidates": 3}
        fin = self.runner(FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [ho])).run()
        self.assertEqual(fin["stop_reason"], "holdout_not_significant")

    # --- 重复发布与冻结 ---
    def test_resume_after_ship_does_not_ship_again(self):
        sh = FakeShipper()
        r = self.runner(FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG]), self._ship_cfg(), sh)
        r.run()
        self.assertEqual(len(sh.pushed), 1)
        self.assertTrue(os.path.isfile(os.path.join(self.out, "SHIPPED.json")))
        self.runner(FakeSteps(self.tmp, []), self._ship_cfg(), sh).run(resume=True)
        self.assertEqual(len(sh.pushed), 1)
        self.assertEqual(r._do_ship(r_final_path(self.out), 7)["result"], "already_shipped")   # 即使强行再调
        self.assertEqual(len(sh.pushed), 1)

    def test_resume_after_freeze_does_not_auto_ship(self):
        sh = FakeShipper()
        clock = {"t": dt.datetime(2026, 12, 10, 20, 0)}
        r = self.runner(FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG]), self._ship_cfg(), sh, lambda: clock["t"])
        r.run()
        clock["t"] = dt.datetime(2026, 12, 11, 3, 0)
        r.run(resume=True)
        self.assertEqual(sh.pushed, [])                                        # --resume 不会在窗口后偷偷发布
        self.assertEqual(r.ship_pending()["result"], "shipped")
        self.assertEqual(r.ship_pending()["result"], "nothing_pending")
        self.assertEqual(len(sh.pushed), 1)

    def test_null_freeze_falls_back_to_default_window(self):
        cfg = it.deep_merge(self._ship_cfg(), {"ship": {"freeze": None}})
        self.assertIsNone(cfg["ship"]["freeze"])
        sh = FakeShipper()
        fin = self.runner(FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG]), cfg, sh,
                          lambda: dt.datetime(2026, 12, 10, 20, 0)).run()
        self.assertEqual(fin["ship"]["result"], "deferred_frozen")
        self.assertEqual(sh.pushed, [])

    def test_explicit_allow_ship_in_freeze(self):
        cfg = it.deep_merge(self._ship_cfg(), {"ship": {"freeze": None, "allow_ship_in_freeze": True}})
        sh = FakeShipper()
        fin = self.runner(FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG]), cfg, sh,
                          lambda: dt.datetime(2026, 12, 10, 20, 0)).run()
        self.assertEqual(fin["ship"]["result"], "shipped")

    def test_failed_push_can_be_retried_with_ship_pending(self):
        class Flaky(FakeShipper):
            fail = True

            def push(self, p, s):
                if self.fail:
                    return {"returncode": 1}
                return super().push(p, s)
        sh = Flaky()
        r = self.runner(FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG]), self._ship_cfg(), sh)
        self.assertEqual(r.run()["ship"]["result"], "push_failed")
        self.assertTrue(os.path.isfile(os.path.join(self.out, "PENDING_RELEASE.json")))
        sh.fail = False
        self.assertEqual(r.ship_pending()["result"], "shipped")
        self.assertEqual(len(sh.embedded), 1)


def r_final_path(out: str) -> str:
    return read_json(os.path.join(out, "final.json"))["final_patch"]["path"]


class CumulativeTrust(unittest.TestCase):
    def test_anchor_limits_drift_from_start(self):
        table = synthetic_table()
        keys = ["ring.cost", "course.cost"]
        w = {p["key"]: p["tune_max"] - p["tune_min"] for p in table["params"]}
        start = {"ring.cost": 30.0, "course.cost": 62.0}
        cur = {"ring.cost": 30.0 + 0.25 * w["ring.cost"], "course.cost": 62.0}      # 已漂移 25%
        nt, _ = it.narrow_table(table, keys, cur, 0.25, start, 0.30)
        by = {p["key"]: p for p in nt["params"]}
        self.assertLessEqual(by["ring.cost"]["tune_max"], 30.0 + 0.30 * w["ring.cost"] + 1e-9)
        self.assertGreaterEqual(by["ring.cost"]["tune_min"], cur["ring.cost"] - 0.25 * w["ring.cost"] - 1e-9)
        far = {"ring.cost": 30.0 + 0.40 * w["ring.cost"], "course.cost": 62.0}
        self.assertTrue(it.trust_violations(table, keys, cur, far, 0.25, anchor_vals=start, anchor_frac=0.30))
        self.assertEqual(it.trust_violations(table, keys, cur, cur, 0.25, anchor_vals=start, anchor_frac=0.30), [])


class StepsHelpers(unittest.TestCase):
    def test_pid_alive_checks_image_name(self):
        self.assertTrue(its.pid_alive(os.getpid(), "python"))
        self.assertFalse(its.pid_alive(os.getpid(), "definitely-not-this-process"))   # PID 存在但不是训练进程
        self.assertFalse(its.pid_alive(4000000, "python"))
        self.assertFalse(its.pid_alive(0))

    def test_prune_checkpoints_keeps_adopted_last_and_newest(self):
        with tempfile.TemporaryDirectory() as td:
            ck = os.path.join(td, "ckpt")
            os.makedirs(ck)
            for n in range(20, 220, 20):
                open(os.path.join(ck, "ckpt_%05d.pt" % n), "wb").close()
            open(os.path.join(ck, "last.pt"), "wb").close()
            adopted = os.path.join(ck, "ckpt_00100.pt")
            gone = its.prune_checkpoints(td, [adopted], 2)
            left = sorted(os.listdir(ck))
            self.assertEqual(left, ["ckpt_00100.pt", "ckpt_00180.pt", "ckpt_00200.pt", "last.pt"])
            self.assertEqual(len(gone), 7)

    def test_free_disk_guard(self):
        self.assertGreater(its.check_free_disk(0.0), 0.0)
        with self.assertRaises(RuntimeError):
            its.check_free_disk(1e9)

    def test_stalled_log_aborts_wait(self):
        with tempfile.TemporaryDirectory() as td:
            write_json(os.path.join(td, "launch.json"), {"pid": 123})
            with self.assertRaises(RuntimeError):
                its.wait_for_training(td, 0.0, 1e9, sleep=lambda s: None, alive=lambda p: True, clock=lambda: 10000.0,
                                      stall_s=3600.0, log_mtime=lambda o: 10000.0 - 7200.0)
            # 日志在更新：不应因停滞而报错（改用超时结束循环）
            with self.assertRaises(TimeoutError):
                t = {"v": 0.0}

                def clock():
                    t["v"] += 1000.0
                    return t["v"]
                its.wait_for_training(td, 0.0, 5000.0, sleep=lambda s: None, alive=lambda p: True, clock=clock,
                                      stall_s=3600.0, log_mtime=lambda o: clock() - 10.0)


if __name__ == "__main__":
    unittest.main()
