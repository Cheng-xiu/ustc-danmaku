"""接受闸门（有效样本闸门）的测试：单测 + 真实回放（tools/balance/runs/adapt-main/round-0X）。
全部为 AI 虚拟玩家对局（danmaku_eval / 训练环境），不是真人数据。
真实回放直接读运行目录里的 eval.json / holdout.json，数据被改动时这些测试先失败（提醒重新核对诊断结论）。
"""
from __future__ import annotations

import os
import tempfile
import unittest

from tools.balance import iterate as it
from tools.balance.common import PATTERNS, ROOT, read_json

RUNS = os.path.join(ROOT, "tools", "balance", "runs", "adapt-main")
BAND = [0.15, 0.40]
TIERS = [{"name": "t0", "weight": 0.5, "target": {"kills_per_min": [10, 20]}},
         {"name": "t1", "weight": 0.5, "target": {"survival_median_sec": [90, 180]}}]
BALANCED = (0.25, 0.25, 0.25, 0.25)
SKEWED = (0.02, 0.90, 0.02, 0.06)
# round-03 实际在留出之前就因振荡停止（没有 holdout.json）；用它验证闸门时配一个留出明显通过的 holdout。
PASS_HO = {"label": "rank1", "point_delta": -0.2, "ci95": [-0.3, -0.1], "n_candidates": 3}


def load(round_name: str, name: str) -> dict:
    return read_json(os.path.join(RUNS, round_name, name))


def gate_of(round_name: str, gates: dict | None = None) -> dict:
    """按生产路径（Runner 用的 build_gate）从真实 eval.json 组装闸门输入。"""
    return it.build_gate(gates if gates is not None else it.DEFAULT_CFG["gates"], load(round_name, "eval.json"))


def gate(distinct: int = 64, kpm: float = 5.0, dead: float = 0.2, **over) -> dict:
    g = {"distinct_by_tier": {"t0": 64, "t2": 64, "t4": distinct}, "kills_per_min_t4": kpm,
         "boss_dead_rate_t4": dead, "min_distinct": 8, "min_kills_per_min_t4": 1.0,
         "max_boss_dead_rate_t4": 0.7}
    g.update(over)
    return g


class ConfigDefaults(unittest.TestCase):
    def test_default_cfg_and_main_config_declare_same_gates(self):
        expect = {"enabled": True, "min_distinct": 8, "min_kills_per_min_t4": 1.0, "max_boss_dead_rate_t4": 0.7}
        self.assertEqual(it.DEFAULT_CFG["gates"], expect)
        cfg = read_json(os.path.join(ROOT, "tools", "balance", "configs", "adapt-main.json"))
        self.assertEqual(cfg["gates"], expect)          # adapt-main.json 显式写出，不靠默认值


class RealReplay(unittest.TestCase):
    """真实回放：第 2 轮留出通过但评估只有 t4 distinct=1、击倒 0.667/分 → 闸门必须拒绝；第 1、3 轮通过。"""

    def test_round02_holdout_passes_but_gate_rejects(self):
        ho = load("round-02", "holdout.json")
        # 先确认读到的是诊断里的真实数字（数据漂移时这里先失败）
        self.assertAlmostEqual(ho["point_delta"], -0.2296, 3)
        self.assertEqual([round(x, 4) for x in ho["ci95"]], [-0.2568, -0.1876])
        self.assertEqual(ho["n_candidates"], 3)
        self.assertTrue(it.accept_decision(ho, True)[0])                 # 改动前的判据：接受（这就是问题）
        g = gate_of("round-02")
        self.assertEqual(g["distinct_by_tier"]["t4"], 1)
        self.assertAlmostEqual(g["kills_per_min_t4"], 0.667, 3)
        self.assertAlmostEqual(g["boss_dead_rate_t4"], 0.0, 6)
        ok, why = it.accept_decision(ho, True, g)
        self.assertFalse(ok)
        self.assertIn("t4", why)
        self.assertIn("有效样本不足：t4 distinct=1 < 8", why)
        self.assertIn("t4 击倒 0.67/分 < 1.0（僵局）", why)
        # 阶段标记供 Runner 写 stop_reason
        ok2, _, stage, detail = it.accept_decision_detail(ho, True, g)
        self.assertFalse(ok2)
        self.assertEqual(stage, "gate")
        self.assertIn("t4", detail["distinct_by_tier"])

    def test_round03_gate_passes(self):
        g = gate_of("round-03")
        self.assertEqual(g["distinct_by_tier"]["t4"], 14)
        self.assertAlmostEqual(g["kills_per_min_t4"], 3.77, 2)
        self.assertAlmostEqual(g["boss_dead_rate_t4"], 0.328, 3)
        ok, why = it.accept_decision(PASS_HO, True, g)
        self.assertTrue(ok, why)

    def test_round01_gate_passes(self):
        ho = load("round-01", "holdout.json")
        g = gate_of("round-01")
        self.assertEqual(g["distinct_by_tier"]["t4"], 23)
        self.assertAlmostEqual(g["kills_per_min_t4"], 5.18, 2)
        ok, why = it.accept_decision(ho, True, g)
        self.assertTrue(ok, why)


class GateBoundaries(unittest.TestCase):
    def test_distinct_boundary(self):
        self.assertTrue(it.accept_decision(PASS_HO, False, gate(distinct=8))[0])      # 恰好 8 通过
        ok, why = it.accept_decision(PASS_HO, False, gate(distinct=7))               # 7 拒绝
        self.assertFalse(ok)
        self.assertIn("t4 distinct=7 < 8", why)

    def test_kills_per_min_boundary(self):
        self.assertTrue(it.accept_decision(PASS_HO, False, gate(kpm=1.0))[0])        # 恰好 1.0 通过
        ok, why = it.accept_decision(PASS_HO, False, gate(kpm=0.999))
        self.assertFalse(ok)
        self.assertIn("t4 击倒 1.00/分 < 1.0（僵局）", why)

    def test_boss_dead_rate_boundary(self):
        self.assertTrue(it.accept_decision(PASS_HO, False, gate(dead=0.7))[0])       # 恰好 0.7 通过
        ok, why = it.accept_decision(PASS_HO, False, gate(dead=0.71))
        self.assertFalse(ok)
        self.assertIn("t4 Boss 死亡率", why)

    def test_every_low_tier_is_listed(self):
        ok, why = it.accept_decision(PASS_HO, False, gate(distinct=64, distinct_by_tier={"t0": 7, "t4": 64}))
        self.assertFalse(ok)
        self.assertIn("t0 distinct=7 < 8", why)
        self.assertNotIn("t4 distinct", why)

    def test_holdout_failure_is_decided_before_gate(self):
        # 闸门只在留出判据通过后才起作用：两者都不通过时，原因与阶段必须是留出的，闸门不改变结论
        bad = {"label": "rank1", "point_delta": 0.05, "ci95": [-0.3, -0.1], "n_candidates": 1}
        ok, why, stage, detail = it.accept_decision_detail(bad, False, gate(distinct=1))
        self.assertFalse(ok)
        self.assertEqual(stage, "holdout")
        self.assertIn("点估计未优于 P_k", why)
        self.assertNotIn("闸门", why)              # 拒绝原因只讲留出，不把闸门失败混进来
        self.assertFalse(detail["ok"])            # 明细仍如实记录闸门自身没通过
        self.assertEqual(detail["distinct_by_tier"]["t4"], 1)

    def test_gate_off_matches_old_behaviour(self):
        ho = load("round-02", "holdout.json")
        self.assertTrue(it.accept_decision(ho, True, None)[0])                       # gate=None：只看留出判据
        self.assertTrue(it.accept_decision(ho, True, dict(gate(), enabled=False))[0])
        self.assertIsNone(it.build_gate({"enabled": False, "min_distinct": 8}, {"distinct_games": {"nn_by_tier": {}}}))
        self.assertTrue(it.accept_decision(ho, True)[0])                              # 不传 gate：改动前行为

    def test_missing_t4_data_is_skipped_and_recorded(self):
        ok, why, detail = it.gate_check({"distinct_by_tier": {"t0": 64}, "min_distinct": 8,
                                         "min_kills_per_min_t4": 1.0, "max_boss_dead_rate_t4": 0.7})
        self.assertTrue(ok, why)                                                      # 缺失不等于拒绝
        self.assertIn("t4.kills_per_min", detail["missing"])
        self.assertIn("t4.boss_dead_rate", detail["missing"])

    def test_non_finite_values_are_missing_not_passing(self):
        ok, _, detail = it.gate_check(gate(kpm=float("nan"), dead=float("inf")))
        self.assertTrue(ok)                                                           # 不因 NaN 误拒
        self.assertIn("t4.kills_per_min", detail["missing"])
        self.assertIn("t4.boss_dead_rate", detail["missing"])
        ok, _, detail = it.gate_check(gate(distinct=float("nan")))
        self.assertIn("t4.distinct", detail["missing"])

    def test_gate_reads_report_nn_t4_not_pool(self):
        ev = {"distinct_games": {"nn_by_tier": {"t4": 1}},
              "report": {"nn": {"t4": {"kills_per_min": 0.1, "boss_dead_rate": 0.0}},
                         "pool": {}},
              "nn": {"t4": {"kills_per_min": 9.0}}}
        g = it.build_gate(it.DEFAULT_CFG["gates"], ev)
        self.assertEqual(g["kills_per_min_t4"], 0.1)


def mk_metrics(energy, use=None, kpm=15.0, surv=120.0):
    use = use or energy

    def tier():
        return {"patterns": {p: {"energy_share": energy[i], "use_share": use[i], "kills_per_100_energy": 1.0}
                             for i, p in enumerate(PATTERNS)},
                "kills_per_min": kpm, "survival_sec": {"median": surv}, "boss_dead_rate": 0.1, "reject_rate": 0.0}
    return {"tiers": {"t0": tier(), "t1": tier()},
            "overall": {"patterns": {p: {"energy_share": energy[i], "use_share": use[i]} for i, p in enumerate(PATTERNS)}}}


def fake_eval(distinct_t4=64, kpm_t4=15.0, dead_t4=0.1):
    """形状同 iterate_steps.evaluate 的输出；占比越界所以不收敛，会走到搜索与留出。"""
    return {"nn": mk_metrics(SKEWED), "pool": mk_metrics(BALANCED),
            "distinct_games": {"nn_by_tier": {"t0": 64, "t1": 64, "t4": distinct_t4}},
            "report": {"nn": {"t4": {"kills_per_min": kpm_t4, "boss_dead_rate": dead_t4}}}}


SIG = {"label": "rank1", "point_delta": -0.3, "ci95": [-0.4, -0.2], "n_candidates": 3}


class FakeSteps(it.Steps):
    """只实现 Runner 需要的五步；不训练、不评估。"""

    def __init__(self, tmp, evals, holdout=None):
        self.tmp, self.evals, self.calls = tmp, list(evals), []
        self.ho = SIG if holdout is None else holdout

    def adapt(self, ctx):
        self.calls.append(("adapt", ctx.k))
        p = os.path.join(self.tmp, "boss_r%d.udnn" % ctx.k)
        with open(p, "wb") as f:
            f.write(b"boss-round-%d" % ctx.k)
        return {"udnn": p, "pt": None, "source": "fake"}

    def evaluate(self, ctx, patch, boss):
        self.calls.append(("evaluate", ctx.k, patch.version))
        return self.evals[ctx.k - 1]

    def search(self, ctx, patch, pool):
        self.calls.append(("search", ctx.k))
        return {"run_dir": "x", "baseline_total": 1.0, "best_total": 0.5}

    def holdout(self, ctx, search):
        self.calls.append(("holdout", ctx.k))
        return dict(self.ho)

    def make_patch(self, ctx, search, holdout, version):
        self.calls.append(("make_patch", ctx.k, version))
        return {"version": version, "name": "教学改革第 %d 版" % (version - 6), "notes": "n",
                "params": [["ring.cost", 20 + version]]}


class RunnerGate(unittest.TestCase):
    """闸门接进 Runner：拒绝时不出补丁、不推进版本；关闭时与改动前一致。"""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = self._td.name
        with open(os.path.join(self.tmp, "init.udnn"), "wb") as f:
            f.write(b"initial-boss")
        self.out = os.path.join(self.tmp, "run")
        self.cfg = it.deep_merge(it.DEFAULT_CFG, {
            "name": "t", "base_config": None, "tiers": TIERS, "start_patch": "none",
            "initial_boss": {"udnn": os.path.join(self.tmp, "init.udnn"), "pt": None},
            "max_rounds": 2, "share_metric": ["energy_share", "use_share"]})

    def tearDown(self):
        self._td.cleanup()

    def run_cfg(self, steps, cfg=None):
        self.logs = []
        r = it.Runner(cfg or self.cfg, self.out, steps, None, lambda: None, self.logs.append)
        return r.run()

    def test_rejected_round_writes_no_patch_and_keeps_version(self):
        # 第 2 轮的真实形状：t4 distinct=1、0.667 击倒/分，留出本身通过
        st = FakeSteps(self.tmp, [fake_eval(1, 0.6667, 0.0), fake_eval(64)])
        fin = self.run_cfg(st)
        self.assertEqual(fin["stop_reason"], "gate_rejected")
        self.assertNotIn("make_patch", [c[0] for c in st.calls])
        s = read_json(os.path.join(self.out, "round-01", "summary.json"))
        self.assertFalse(s["accepted"])
        self.assertEqual(s["stop_reason"], "gate_rejected")
        self.assertIn("闸门", s["holdout"]["accept_reason"])
        self.assertIn("t4 distinct=1", s["holdout"]["accept_reason"])
        self.assertFalse(s["gate"]["ok"])
        self.assertFalse(os.path.isfile(os.path.join(self.out, "round-01", "patch_out.json")))
        self.assertFalse(os.path.isdir(os.path.join(self.out, "round-02")))
        self.assertEqual(fin["final_patch"]["version"], 6)
        self.assertTrue(any("闸门" in x for x in self.logs))

    def test_holdout_failure_keeps_gate_detail_honest(self):
        # 同一轮里留出不通过、闸门也不通过：停止原因是 holdout，但 summary.gate.ok 不得写成 true
        st = FakeSteps(self.tmp, [fake_eval(1, 0.6667, 0.0), fake_eval(64)],
                       holdout={"label": None, "reason": "没有候选优于 P_k"})
        fin = self.run_cfg(st)
        self.assertEqual(fin["stop_reason"], "holdout_not_significant")
        s = read_json(os.path.join(self.out, "round-01", "summary.json"))
        self.assertFalse(s["accepted"])
        self.assertFalse(s["gate"]["ok"])
        self.assertEqual(s["gate"]["distinct_by_tier"]["t4"], 1)
        self.assertAlmostEqual(s["gate"]["kills_per_min_t4"], 0.6667, 3)
        self.assertFalse(os.path.isfile(os.path.join(self.out, "round-01", "patch_out.json")))
        self.assertEqual(fin["final_patch"]["version"], 6)

    def test_missing_gate_fields_log_a_warning(self):
        # eval.json 缺 t4 数值时闸门按原规则放行，但必须留下告警：字段改名不能等于通过
        ev = fake_eval(64)
        ev["report"] = {"nn": {}}
        st = FakeSteps(self.tmp, [ev, fake_eval(64)])
        fin = self.run_cfg(st)
        s = read_json(os.path.join(self.out, "round-01", "summary.json"))
        self.assertTrue(s["gate"]["ok"])
        self.assertIn("t4.kills_per_min", s["gate"]["missing"])
        self.assertIn("t4.boss_dead_rate", s["gate"]["missing"])
        self.assertTrue(any("闸门数据缺失" in x for x in self.logs))
        self.assertEqual(fin["final_patch"]["version"], 7)

    def test_gates_disabled_accepts_as_before(self):
        cfg = it.deep_merge(self.cfg, {"gates": {"enabled": False}})
        st = FakeSteps(self.tmp, [fake_eval(1, 0.6667, 0.0), fake_eval(64)])
        fin = self.run_cfg(st, cfg)
        self.assertEqual(fin["stop_reason"], "max_rounds")
        s = read_json(os.path.join(self.out, "round-01", "summary.json"))
        self.assertTrue(s["accepted"])
        self.assertFalse(s["gate"]["enabled"])
        self.assertTrue(os.path.isfile(os.path.join(self.out, "round-01", "patch_out.json")))
        self.assertEqual(read_json(os.path.join(self.out, "round-02", "patch_in.json"))["version"], 7)
        self.assertEqual(fin["final_patch"]["version"], 7)


if __name__ == "__main__":
    unittest.main()
