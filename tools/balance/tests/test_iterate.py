"""tools/balance/iterate.py 与 iterate_steps.py 的测试：全部用假实现，不跑训练/评估/搜索。"""
from __future__ import annotations

import datetime as dt
import json
import os
import tempfile
import unittest

import numpy as np

from tools.balance import iterate as it
from tools.balance import iterate_steps as its
from tools.balance import objective as obj
from tools.balance.common import PATTERNS, read_json, write_json
from tools.balance.evaluate import aggregate
from tools.balance.space import SearchSpace
from tools.balance.tests.fixtures import settings as fx_settings, synthetic_table, unit

BAND = [0.15, 0.40]
TIERS = [{"name": "t0", "weight": 0.5, "target": {"kills_per_min": [10, 20]}},
         {"name": "t1", "weight": 0.5, "target": {"survival_median_sec": [90, 180]}}]


def mk_metrics(energy, use=None, kpm=15.0, surv=120.0) -> dict:
    """合成指标（形状同 evaluate.aggregate 的输出）：两个档位占比相同。"""
    use = use or energy

    def tier():
        return {"patterns": {p: {"energy_share": energy[i], "use_share": use[i], "kills_per_100_energy": 1.0}
                             for i, p in enumerate(PATTERNS)},
                "kills_per_min": kpm, "survival_sec": {"median": surv}, "boss_dead_rate": 0.1, "reject_rate": 0.0}
    return {"tiers": {"t0": tier(), "t1": tier()},
            "overall": {"patterns": {p: {"energy_share": energy[i], "use_share": use[i]} for i, p in enumerate(PATTERNS)}}}


BALANCED = (0.25, 0.25, 0.25, 0.25)
SKEWED = (0.02, 0.90, 0.02, 0.06)


class PureLogic(unittest.TestCase):
    def test_imbalance_matches_objective_share_term(self):
        st = fx_settings()
        units = [unit(1, energy=(300, 10, 10, 10)), unit(2, energy=(100, 100, 100, 100))]
        m = aggregate(units, st)
        tiers = [{"name": t.name, "weight": t.weight} for t in st.tiers]
        res = obj.compute(m, np.zeros(1), np.zeros(1), st, {"share_metric": ["energy_share", "use_share"]})
        self.assertAlmostEqual(it.imbalance_index(m, tiers, BAND, ["energy_share", "use_share"]), res["terms"]["share"], 9)
        res = obj.compute(m, np.zeros(1), np.zeros(1), st)
        self.assertAlmostEqual(it.imbalance_index(m, tiers, BAND, ["energy_share"]), res["terms"]["share"], 9)

    def test_convergence(self):
        ok = it.check_convergence(mk_metrics(BALANCED), mk_metrics(BALANCED), TIERS, BAND)
        self.assertTrue(ok["converged"])
        # 能量占比在带内、次数占比不在带内 → 不收敛
        bad_use = it.check_convergence(mk_metrics(BALANCED, use=SKEWED), mk_metrics(BALANCED), TIERS, BAND)
        self.assertFalse(bad_use["converged"])
        self.assertTrue(bad_use["shares"]["energy_ok"] and not bad_use["shares"]["use_ok"])
        # 占比好但难度指标出带（kills_per_min 25 > 20）→ 不收敛
        hard = it.check_convergence(mk_metrics(BALANCED), mk_metrics(BALANCED, kpm=25.0), TIERS, BAND)
        self.assertFalse(hard["converged"])
        self.assertFalse(hard["difficulty"]["in_band"])
        # 占比越界
        self.assertFalse(it.check_convergence(mk_metrics(SKEWED), mk_metrics(BALANCED), TIERS, BAND)["converged"])

    def test_stagnation_rule(self):
        self.assertTrue(it.stagnated([1.0, 0.95, 0.93]))          # 5%、2.1%：连续两轮不足 10%
        self.assertFalse(it.stagnated([1.0, 0.7, 0.68]))          # 30%、2.9%：第一次下降够多
        self.assertFalse(it.stagnated([1.0, 0.99, 0.80]))         # 最近一轮下降 19%
        self.assertTrue(it.stagnated([1.0, 0.9, 1.1, 1.2]))       # 上升也算不足
        self.assertFalse(it.stagnated([1.0, 0.95]))               # 点数不够

    def test_accept_decision(self):
        self.assertTrue(it.accept_decision({"label": "rank1", "point_delta": -0.2, "ci95": [-0.3, -0.1]})[0])
        self.assertFalse(it.accept_decision({"label": "rank1", "point_delta": -0.2, "ci95": [-0.3, 0.05]})[0])
        self.assertFalse(it.accept_decision({"label": "rank1", "point_delta": 0.1, "ci95": [-0.3, -0.1]})[0])
        self.assertFalse(it.accept_decision({"label": None, "reason": "没有候选"})[0])

    def test_freeze_window(self):
        fz = {"start": "2026-12-10T16:00:00", "end": "2026-12-11T02:00:00"}
        D = dt.datetime
        self.assertFalse(it.is_frozen(D(2026, 12, 10, 15, 59, 59), fz))
        self.assertTrue(it.is_frozen(D(2026, 12, 10, 16, 0, 0), fz))
        self.assertTrue(it.is_frozen(D(2026, 12, 11, 1, 59, 59), fz))
        self.assertFalse(it.is_frozen(D(2026, 12, 11, 2, 0, 0), fz))
        self.assertFalse(it.is_frozen(D(2026, 12, 9, 12, 0, 0), fz))
        self.assertFalse(it.is_frozen(D(2026, 12, 10, 18, 0, 0), None))

    def test_fnv1a(self):
        self.assertEqual(it.fnv1a32(b""), 2166136261)
        self.assertEqual(it.fnv1a32(b"a"), 0xE40C292C)
        self.assertEqual(it.fnv1a32(b"foobar"), 0xBF9CF968)


class TrustRegion(unittest.TestCase):
    def test_narrowed_decode_stays_within_25_percent(self):
        table = synthetic_table()
        keys = [p["key"] for p in table["params"] if p["key"] not in ("boss.hp", "course.corridor_width")]
        base = {"ring.cost": 30.0, "course.cost": 62.0, "shower.cost": 100.0, "ring.bullet_speed": 280.0,
                "perk.energy_regen.magnitude": 0.1}
        nt, ratio = it.narrow_table(table, keys, base, 0.25)
        self.assertTrue(0.0 < ratio <= 0.5 + 1e-9)
        sp = SearchSpace(nt, keys, base)
        orig = {p["key"]: p for p in table["params"]}
        rng = np.random.RandomState(3)
        vecs = [rng.random_sample(len(keys)) for _ in range(1500)] + [np.zeros(len(keys)), np.ones(len(keys))]
        for x in vecs:
            vals = sp.decode(x)
            self.assertEqual(it.trust_violations(table, keys, base, vals, 0.25), [])
            for k, v in vals.items():
                w = orig[k]["tune_max"] - orig[k]["tune_min"]
                b = base.get(k, orig[k]["default"])
                self.assertLessEqual(abs(v - b), 0.25 * w + 1e-6, k)
                self.assertGreaterEqual(v, orig[k]["hard_min"])
                self.assertLessEqual(v, orig[k]["hard_max"])

    def test_window_clipped_to_original_range_and_hard_bounds_kept(self):
        table = synthetic_table()
        nt, _ = it.narrow_table(table, ["shower.cost"], {"shower.cost": 100.0}, 0.25)
        row = next(p for p in nt["params"] if p["key"] == "shower.cost")
        self.assertEqual(row["tune_max"], 100)               # 原区间上界 100，不外扩
        self.assertAlmostEqual(row["tune_min"], 100 - 0.25 * 40)
        self.assertEqual((row["hard_min"], row["hard_max"]), (30, 100))
        other = next(p for p in nt["params"] if p["key"] == "ring.cost")
        self.assertEqual((other["tune_min"], other["tune_max"]), (15, 40))   # 非搜索键不变

    def test_violation_detected(self):
        table = synthetic_table()
        bad = it.trust_violations(table, ["ring.cost"], {"ring.cost": 25.0}, {"ring.cost": 40.0}, 0.25)  # 15 > 0.25×25
        self.assertEqual(len(bad), 1)


class Pool(unittest.TestCase):
    def test_pool_mix_and_previous_kept(self):
        cfg = it.DEFAULT_CFG
        pool = it.build_search_pool(cfg, {"udnn": "cur.udnn"}, {"udnn": "prev.udnn"})
        self.assertEqual([b["name"] for b in pool], ["nn_current", "nn_previous", "skilled", "casual"])
        self.assertEqual([b["weight"] for b in pool], [0.4, 0.2, 0.2, 0.2])
        self.assertEqual((pool[0]["model"], pool[1]["model"]), ("cur.udnn", "prev.udnn"))
        self.assertAlmostEqual(sum(b["weight"] for b in pool), 1.0)


# ───────────────────────── 状态机 ─────────────────────────

class FakeSteps(it.Steps):
    def __init__(self, tmp, evals, holdouts=None, interrupt_after=None):
        self.tmp, self.evals, self.holdouts = tmp, list(evals), list(holdouts or [])
        self.calls: list = []
        self.pools: list = []
        self.interrupt_after = interrupt_after

    def _boom(self, name):
        if self.interrupt_after == name:
            self.interrupt_after = None
            raise KeyboardInterrupt(name)

    def adapt(self, ctx):
        self.calls.append(("adapt", ctx.k))
        p = os.path.join(self.tmp, "boss_r%d.udnn" % ctx.k)
        with open(p, "wb") as f:
            f.write(b"boss-round-%d" % ctx.k)
        return {"udnn": p, "pt": None, "source": "fake"}

    def evaluate(self, ctx, patch, boss):
        self.calls.append(("evaluate", ctx.k, patch.version))
        self._boom("evaluate")
        return self.evals[ctx.k - 1]

    def search(self, ctx, patch, pool):
        self.calls.append(("search", ctx.k))
        self.pools.append(pool)
        return {"run_dir": "x", "baseline_total": 1.0, "best_total": 0.5}

    def holdout(self, ctx, search):
        self.calls.append(("holdout", ctx.k))
        return self.holdouts[ctx.k - 1]

    def make_patch(self, ctx, search, holdout, version):
        self.calls.append(("make_patch", ctx.k, version))
        return {"version": version, "name": "教学改革第 %d 版" % (version - 6), "notes": "n",
                "params": [["ring.cost", 20 + version]]}


class FakeShipper(it.Shipper):
    def __init__(self):
        self.pushed, self.embedded = [], []

    def push(self, patch_path, server):
        self.pushed.append(patch_path)
        return {"returncode": 0}

    def embed(self, patch_path):
        self.embedded.append(patch_path)
        return {"returncode": 0}


def ev(energy, use=None, kpm=15.0):
    m = mk_metrics(energy, use, kpm)
    return {"nn": m, "pool": mk_metrics(BALANCED, kpm=kpm), "distinct_games": {"nn_by_tier": {"t0": 64, "t1": 64}}}


SIG = {"label": "rank1", "significant": True, "point_delta": -0.3, "ci95": [-0.4, -0.2]}
NOSIG = {"label": "rank1", "significant": False, "point_delta": -0.05, "ci95": [-0.2, 0.1]}


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = self._td.name
        with open(os.path.join(self.tmp, "init.udnn"), "wb") as f:
            f.write(b"initial-boss")
        self.cfg = it.deep_merge(it.DEFAULT_CFG, {
            "name": "t", "base_config": None, "tiers": TIERS, "start_patch": "none",
            "initial_boss": {"udnn": os.path.join(self.tmp, "init.udnn"), "pt": None},
            "max_rounds": 4, "share_metric": ["energy_share", "use_share"]})
        self.out = os.path.join(self.tmp, "run")

    def tearDown(self):
        self._td.cleanup()

    def runner(self, steps, cfg=None, shipper=None, now=None):
        return it.Runner(cfg or self.cfg, self.out, steps, shipper, now or (lambda: dt.datetime(2026, 12, 9, 12, 0)),
                         log=lambda s: None)

    def test_converged_at_round_one_skips_search(self):
        st = FakeSteps(self.tmp, [ev(BALANCED)])
        fin = self.runner(st).run()
        self.assertEqual(fin["stop_reason"], "converged")
        self.assertEqual([c[0] for c in st.calls], ["adapt", "evaluate"])
        self.assertEqual(fin["final_patch"]["version"], 6)
        s = read_json(os.path.join(self.out, "round-01", "summary.json"))
        self.assertTrue(s["eval"]["converged"])
        self.assertEqual(s["boss"]["fnv1a"], it.fnv1a32(b"boss-round-1"))
        self.assertEqual(len(s["boss"]["sha256"]), 64)

    def test_versions_increment_and_previous_boss_kept(self):
        st = FakeSteps(self.tmp, [ev(SKEWED), ev((0.1, 0.5, 0.2, 0.2)), ev(BALANCED)], [SIG, SIG])
        fin = self.runner(st).run()
        self.assertEqual(fin["stop_reason"], "converged")
        makes = [c for c in st.calls if c[0] == "make_patch"]
        self.assertEqual([(c[1], c[2]) for c in makes], [(1, 7), (2, 8)])       # 版本号逐轮 +1
        self.assertEqual([c[2] for c in st.calls if c[0] == "evaluate"], [6, 7, 8])
        self.assertEqual(fin["final_patch"]["version"], 8)
        # 第 1 轮的“上一轮 Boss”= 初始 Boss；第 2 轮 = 第 1 轮适应后的 Boss
        self.assertTrue(st.pools[0][1]["model"].endswith("init.udnn"))
        self.assertTrue(st.pools[0][0]["model"].endswith("boss_r1.udnn"))
        self.assertTrue(st.pools[1][1]["model"].endswith("boss_r1.udnn"))
        self.assertTrue(st.pools[1][0]["model"].endswith("boss_r2.udnn"))
        self.assertEqual([b["weight"] for b in st.pools[1]], [0.4, 0.2, 0.2, 0.2])
        # patch_in 逐轮落盘；iterations.csv 三行
        self.assertEqual(read_json(os.path.join(self.out, "round-02", "patch_in.json"))["version"], 7)
        self.assertEqual(read_json(os.path.join(self.out, "round-03", "patch_in.json"))["version"], 8)
        rows = open(os.path.join(self.out, "iterations.csv"), encoding="utf-8").read().strip().splitlines()
        self.assertEqual(len(rows), 4)
        self.assertEqual(fin["final_patch"]["path"].replace("\\", "/").split("/")[-2:], ["round-02", "patch_out.json"])

    def test_holdout_not_significant_stops(self):
        st = FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [NOSIG])
        fin = self.runner(st).run()
        self.assertEqual(fin["stop_reason"], "holdout_not_significant")
        self.assertNotIn("make_patch", [c[0] for c in st.calls])
        self.assertEqual(fin["final_patch"]["version"], 6)
        s = read_json(os.path.join(self.out, "round-01", "summary.json"))
        self.assertFalse(s["accepted"])
        self.assertIn("不显著", s["holdout"]["accept_reason"])

    def test_max_rounds_stops_without_search(self):
        cfg = it.deep_merge(self.cfg, {"max_rounds": 2})
        st = FakeSteps(self.tmp, [ev(SKEWED), ev((0.1, 0.5, 0.2, 0.2))], [SIG])
        fin = self.runner(st, cfg).run()
        self.assertEqual(fin["stop_reason"], "max_rounds")
        self.assertEqual([c for c in st.calls if c[0] == "search"], [("search", 1)])   # 最后一轮不再搜索
        self.assertEqual(fin["final_patch"]["version"], 7)

    def test_stagnation_stops_at_round_three(self):
        # 失衡指数基本不降（占比略有变化）：第 3 轮评估后连续两轮下降不足 10% → 停止
        e1, e2, e3 = ev((0.02, 0.90, 0.02, 0.06)), ev((0.02, 0.89, 0.02, 0.07)), ev((0.02, 0.89, 0.025, 0.065))
        st = FakeSteps(self.tmp, [e1, e2, e3], [SIG, SIG])
        fin = self.runner(st).run()
        self.assertEqual(fin["stop_reason"], "stagnated")
        self.assertEqual(fin["rounds_run"], 3)
        self.assertEqual([c[0] for c in st.calls if c[1] == 3], ["adapt", "evaluate"])

    def test_resume_does_not_redo_finished_steps(self):
        st1 = FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG], interrupt_after="evaluate")
        with self.assertRaises(KeyboardInterrupt):
            self.runner(st1).run()
        self.assertEqual([c[0] for c in st1.calls], ["adapt", "evaluate"])
        st2 = FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG])
        fin = self.runner(st2).run(resume=True)
        self.assertEqual(fin["stop_reason"], "converged")
        self.assertEqual([c for c in st2.calls if c[0] == "adapt"], [("adapt", 2)])     # 第 1 轮适应不重做（不重复训练）
        self.assertEqual([c[:2] for c in st2.calls if c[0] == "evaluate"], [("evaluate", 1), ("evaluate", 2)])

    def test_resume_requires_flag_and_state(self):
        st = FakeSteps(self.tmp, [ev(BALANCED)])
        self.runner(st).run()
        with self.assertRaises(SystemExit):
            self.runner(FakeSteps(self.tmp, [ev(BALANCED)])).run()                       # 没有 --resume
        with self.assertRaises(SystemExit):
            it.Runner(self.cfg, os.path.join(self.tmp, "empty"), st, None, log=lambda s: None).run(resume=True)

    def test_completed_run_resume_is_noop(self):
        st = FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG])
        self.runner(st).run()
        st2 = FakeSteps(self.tmp, [])
        fin = self.runner(st2).run(resume=True)
        self.assertEqual(st2.calls, [])
        self.assertEqual(fin["stop_reason"], "converged")

    def test_auto_ship_default_off(self):
        self.assertFalse(it.DEFAULT_CFG["ship"]["auto_ship"])
        sh = FakeShipper()
        st = FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG])
        fin = self.runner(st, shipper=sh).run()
        self.assertEqual((sh.pushed, sh.embedded), ([], []))
        self.assertEqual(fin["ship"]["result"], "disabled")

    def _ship_cfg(self):
        return it.deep_merge(self.cfg, {"ship": {"auto_ship": True, "server": "http://x"}})

    def test_ship_when_open(self):
        sh = FakeShipper()
        st = FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG])
        fin = self.runner(st, self._ship_cfg(), sh, lambda: dt.datetime(2026, 12, 9, 12, 0)).run()
        self.assertEqual(len(sh.pushed), 1)
        self.assertEqual(sh.embedded, sh.pushed)
        self.assertEqual(fin["ship"]["result"], "shipped")
        self.assertTrue(os.path.isfile(os.path.join(self.out, "TODO_REBUILD.txt")))   # 只写待办，不自己构建

    def test_freeze_window_blocks_push_and_ship_pending_later(self):
        sh = FakeShipper()
        clock = {"t": dt.datetime(2026, 12, 10, 20, 0)}
        st = FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG])
        r = self.runner(st, self._ship_cfg(), sh, lambda: clock["t"])
        fin = r.run()
        self.assertEqual(fin["ship"]["result"], "deferred_frozen")
        self.assertEqual((sh.pushed, sh.embedded), ([], []))
        self.assertTrue(os.path.isfile(os.path.join(self.out, "PENDING_RELEASE.json")))
        self.assertEqual(r.ship_pending()["result"], "still_frozen")
        clock["t"] = dt.datetime(2026, 12, 11, 2, 30)
        self.assertEqual(r.ship_pending()["result"], "shipped")
        self.assertEqual(len(sh.pushed), 1)
        self.assertFalse(os.path.isfile(os.path.join(self.out, "PENDING_RELEASE.json")))

    def test_failed_push_does_not_embed(self):
        class Bad(FakeShipper):
            def push(self, p, s):
                return {"returncode": 1}
        sh = Bad()
        st = FakeSteps(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG])
        fin = self.runner(st, self._ship_cfg(), sh).run()
        self.assertEqual(fin["ship"]["result"], "push_failed")
        self.assertEqual(sh.embedded, [])

    def test_wrong_patch_version_rejected(self):
        class WrongVersion(FakeSteps):
            def make_patch(self, ctx, search, holdout, version):
                d = super().make_patch(ctx, search, holdout, version)
                d["version"] = version + 1
                return d
        with self.assertRaises(RuntimeError):
            self.runner(WrongVersion(self.tmp, [ev(SKEWED), ev(BALANCED)], [SIG])).run()

    def test_start_patch_fallback_to_v6(self):
        p, why = it.load_start_patch(["/no/such/patch.json"])
        self.assertEqual(p.version, 6)
        d = os.path.join(self.tmp, "p.json")
        write_json(d, {"version": 7, "name": "x", "params": [["ring.cost", 20]]})
        p, _ = it.load_start_patch([d])
        self.assertEqual((p.version, p.values()), (7, {"ring.cost": 20.0}))


# ───────────────────────── 训练等待与配置生成 ─────────────────────────

class TrainingWait(unittest.TestCase):
    def test_reuse_run_waits_until_summary(self):
        with tempfile.TemporaryDirectory() as td:
            write_json(os.path.join(td, "launch.json"), {"pid": 4242})
            sleeps = []

            def fake_sleep(s):
                sleeps.append(s)
                if len(sleeps) == 3:
                    write_json(os.path.join(td, "summary.json"), {"env_steps": 1})

            res = its.wait_for_training(td, poll_sec=5, sleep=fake_sleep, alive=lambda pid: True, log=lambda s: None)
            self.assertEqual(res["env_steps"], 1)
            self.assertEqual(len(sleeps), 3)

    def test_dead_process_without_summary_relaunches_then_fails(self):
        with tempfile.TemporaryDirectory() as td:
            write_json(os.path.join(td, "launch.json"), {"pid": 1})
            relaunches = []
            with self.assertRaises(RuntimeError):
                its.wait_for_training(td, sleep=lambda s: None, alive=lambda p: False,
                                      relaunch=lambda: relaunches.append(1), max_restarts=2, log=lambda s: None)
            self.assertEqual(len(relaunches), 2)

    def test_timeout(self):
        with tempfile.TemporaryDirectory() as td:
            write_json(os.path.join(td, "launch.json"), {"pid": 1})
            t = {"v": 0.0}

            def clock():
                t["v"] += 100.0
                return t["v"]
            with self.assertRaises(TimeoutError):
                its.wait_for_training(td, timeout_s=250, sleep=lambda s: None, alive=lambda p: True, clock=clock,
                                      log=lambda s: None)

    def test_real_adapt_reuse_waits_and_never_launches(self):
        """reuse_boss_run：第 1 轮不启动训练，等已有运行结束后取最终模型。"""
        with tempfile.TemporaryDirectory() as td:
            run = os.path.join(td, "boss-b2")
            os.makedirs(os.path.join(run, "models"))
            os.makedirs(os.path.join(run, "ckpt"))
            for n in (20, 40):
                open(os.path.join(run, "models", "boss_%05d.udnn" % n), "wb").write(b"m%d" % n)
                open(os.path.join(run, "ckpt", "ckpt_%05d.pt" % n), "wb").write(b"c%d" % n)
            write_json(os.path.join(run, "launch.json"), {"pid": 9})
            calls = {"wait": 0, "launch": 0}
            orig_wait, orig_run = its.wait_for_training, its.RealSteps._run

            def fake_wait(out_dir, *a, **k):
                calls["wait"] += 1
                write_json(os.path.join(run, "summary.json"), {"done": True})   # 模拟“等到结束”
                return {}
            its.wait_for_training = fake_wait
            its.RealSteps._run = lambda self, *a, **k: calls.__setitem__("launch", calls["launch"] + 1)
            try:
                cfg = it.deep_merge(it.DEFAULT_CFG, {"base_config": "tools/balance/configs/v7.json", "reuse_boss_run": run})
                ctx = it.RoundCtx(1, td, cfg, TIERS, td, lambda s: None)
                ctx.extra = {"previous_boss": {"udnn": "x", "pt": "y"}, "patch": it.Patch(7, "p", [["ring.cost", 20]])}
                out = its.RealSteps(cfg).adapt(ctx)
            finally:
                its.wait_for_training, its.RealSteps._run = orig_wait, orig_run
            self.assertEqual(calls, {"wait": 1, "launch": 0})
            self.assertEqual(out["update"], 40)
            self.assertTrue(out["udnn"].endswith("boss_00040.udnn"))
            self.assertTrue(out["pt"].endswith("ckpt_00040.pt"))
            self.assertEqual(out["fnv1a"], it.fnv1a32(b"m40"))

    def test_make_adapt_config(self):
        tpl = {"name": "t", "out_dir": "o", "ppo": {"total_steps": 1, "seed": 1, "league_dir": "x"}, "env_args": {"params": {}},
               "league_sources": ["a"]}
        with tempfile.TemporaryDirectory() as td:
            f = os.path.join(td, "m.udnn")
            open(f, "wb").write(b"abc")
            c = its.make_adapt_config(tpl, "boss-adapt-x-r01", "tools/train/runs/boss-adapt-x-r01", "ck.pt", 150_000_000,
                                      {"ring.cost": 20.0}, [f], 101)
        self.assertEqual(c["ppo"]["init_from"], "ck.pt")
        self.assertEqual(c["ppo"]["total_steps"], 150_000_000)
        self.assertEqual(c["env_args"]["params"], {"ring.cost": 20.0})
        self.assertEqual(c["ppo"]["league_dir"], "tools/train/runs/boss-adapt-x-r01/league")
        self.assertIn("m.udnn", c["league"]["members"])
        self.assertNotIn("league_sources", c)


class Defaults(unittest.TestCase):
    def test_default_config_values(self):
        d = it.DEFAULT_CFG
        self.assertEqual(d["max_rounds"], 4)
        self.assertEqual(d["adapt"]["steps"], 150_000_000)
        self.assertEqual(d["search"]["trust_region"], 0.25)
        self.assertEqual(d["ship"]["freeze"], {"start": "2026-12-10T16:00:00", "end": "2026-12-11T02:00:00"})
        self.assertFalse(d["ship"]["auto_ship"])

    def test_shipped_configs_load(self):
        for name in ("adapt-v7.json", "adapt-smoke.json"):
            cfg = it.load_config("tools/balance/configs/" + name, False)
            self.assertFalse(cfg["ship"]["auto_ship"])


class PlotSmoke(unittest.TestCase):
    def test_plots_render_from_iterations_csv(self):
        from tools.balance import iterate_plot as ip
        with tempfile.TemporaryDirectory() as td:
            st = FakeSteps(td, [ev(SKEWED), ev((0.1, 0.5, 0.2, 0.2)), ev(BALANCED)], [SIG, SIG])
            with open(os.path.join(td, "init.udnn"), "wb") as f:
                f.write(b"i")
            cfg = it.deep_merge(it.DEFAULT_CFG, {"name": "p", "base_config": None, "tiers": TIERS, "start_patch": "none",
                                                 "initial_boss": {"udnn": os.path.join(td, "init.udnn"), "pt": None}})
            it.Runner(cfg, os.path.join(td, "run"), st, None, log=lambda s: None).run()
            out = os.path.join(td, "fig")
            self.assertEqual(ip.main(["--run", os.path.join(td, "run"), "--out-dir", out, "--tag", "test"]), 0)
            for n in ("balance-adaptive-imbalance-test.png", "balance-adaptive-shares-test.png"):
                self.assertGreater(os.path.getsize(os.path.join(out, n)), 5000)


if __name__ == "__main__":
    unittest.main()
