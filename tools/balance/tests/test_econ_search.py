"""经济系统 v2 参数搜索器（tools/balance/econ_search.py）的测试。

纯函数部分不需要构建产物；用到参数表的用例需要 build/native/sim.exe（67 键），用到对局的用例需要
build/train-env/danmaku_eval.exe（含逐局 saturated 等经济诊断字段），缺失时跳过。数据均为 AI 虚拟玩家对局。
"""
from __future__ import annotations

import csv
import io
import json
import os
import shutil
import tempfile
import unittest
from contextlib import redirect_stdout

from tools.balance import econ_search as es
from tools.balance import longrun as lr
from tools.balance.common import PATTERNS, canonical_params_key
from tools.balance.space import load_param_table
from tools.balance.tests.fixtures import EVAL_EXE, SIM

HAVE_SIM = os.path.isfile(SIM)
HAVE_EVAL = os.path.isfile(EVAL_EXE)


def _cell(use, en, kpm=20.0, idle=0.1, noen=0.0, kpg=100.0, sd=0.0, p37=0.3, satmed=0.0, cpm=20.0, epm=500.0,
          games=1024, surv=300.0):
    return {"use_share": list(use), "energy_share": list(en), "kills_per_min": kpm, "idle_ratio": idle,
            "no_energy_rate": noen, "kills_per_game": kpg, "kills_sd": sd, "p_gpa37_lower": p37,
            "sat_patterns_median": satmed, "casts_per_min": cpm, "energy_per_min": epm, "games": games,
            "survival_mean_sec": surv}


Q = [.25] * 4


class PureFunctions(unittest.TestCase):
    def test_band_dist(self):
        self.assertEqual(es.band_dist(0.25), 0.0)
        self.assertEqual(es.band_dist(0.20), 0.0)
        self.assertEqual(es.band_dist(0.30), 0.0)
        self.assertAlmostEqual(es.band_dist(0.05), 0.15)
        self.assertAlmostEqual(es.band_dist(0.48), 0.18)

    def test_feasible_share_and_guard(self):
        base = {"a/t0": _cell(Q, Q, idle=0.10, noen=0.0, cpm=20.0, epm=500.0)}
        # 次数占比 48/5/41/6 → d = .18/.15/.11/.14；Boss 强度与 v7 相同（可行）
        m = {"a/t0": _cell([.48, .05, .41, .06], Q, idle=0.20, noen=0.08, cpm=8.0, epm=400.0)}
        r = es.compute_objective(m, base)
        share = .18 ** 2 + .15 ** 2 + .11 ** 2 + .14 ** 2
        self.assertTrue(r["feasible"])
        self.assertEqual(r["violation"], 0.0)
        self.assertAlmostEqual(r["terms"]["share"], share)
        # 空转 +0.10、no_energy +0.08、出招/分钟 −60%、能量/分钟 −20%
        guard = (0.10 - 0.05) ** 2 + (0.08 - 0.05) ** 2 + (0.60 - 0.50) ** 2 + (0.20 - 0.15) ** 2
        self.assertAlmostEqual(r["terms"]["guard"], guard)
        w = es.DEFAULT_OBJECTIVE["weights"]
        self.assertAlmostEqual(r["total"], w["share"] * share + w["guard"] * guard)
        self.assertLess(r["total"], es.DEFAULT_OBJECTIVE["infeasible_offset"])

    def test_kills_per_game_is_two_sided_hard_constraint(self):
        base = {"a/t0": _cell(Q, Q, kpg=100.0)}
        ok = es.compute_objective({"a/t0": _cell([.48, .05, .41, .06], Q, kpg=96.0)}, base)
        self.assertTrue(ok["feasible"])
        for kpg in (70.0, 130.0):  # 削弱 30% 与增强 30% 都不可行（钉在 v7）
            r = es.compute_objective({"a/t0": _cell(Q, Q, kpg=kpg)}, base)
            self.assertFalse(r["feasible"], kpg)
            # K1：(0.30 − 0.05)/0.05 = 5；K2（单格时池化同值）：5
            self.assertAlmostEqual(r["by_cell"]["a/t0"]["viol_kills"], 5.0)
            self.assertAlmostEqual(r["constraints"]["viol_pooled_kills"], 5.0)
            self.assertAlmostEqual(r["total"], 200.0 + 10.0 * 10.0)
            # 占比完美但不可行，也排在占比很差的可行候选之后（字典序）
            self.assertGreater(r["total"], ok["total"])
        r = es.compute_objective({"a/t0": _cell(Q, Q, kpg=94.0)}, base)  # 超出 0.01 → V = 0.2 + 0.2
        self.assertFalse(r["feasible"])
        self.assertAlmostEqual(r["violation"], 0.4)
        self.assertAlmostEqual(r["total"], 200.0 + 10.0 * 0.4)
        r = es.compute_objective({"a/t0": _cell(Q, Q, kpg=1.0)}, base)  # V = 2 × 18.8 → 576
        self.assertAlmostEqual(r["total"], 200.0 + 10.0 * 2 * (0.99 - 0.05) / 0.05)
        r = es.compute_objective({"a/t0": _cell(Q, Q, kpg=1000.0)}, base)  # 极端增强：封顶 999（失败为 1000）
        self.assertEqual(r["total"], es.INFEASIBLE_CAP)

    def test_noise_aware_tolerance(self):
        # 逐局标准差 50、均值 100、n = 192 → se = √2·50/(100·√192) ≈ 0.0510 → 容差 = 2·se ≈ 0.102
        base = {"a/t0": _cell(Q, Q, kpg=100.0, sd=50.0, games=192)}
        r = es.compute_objective({"a/t0": _cell(Q, Q, kpg=92.0, sd=50.0, games=192)}, base)
        se = (2 ** 0.5) * 50 / (100 * 192 ** 0.5)
        self.assertAlmostEqual(r["by_cell"]["a/t0"]["kills_per_game_tol"], 2 * se)
        self.assertEqual(r["by_cell"]["a/t0"]["viol_kills"], 0.0)
        # 四格池化：tolKpool = max(0.05, 2·√(4·se²)/4) = max(0.05, se)
        cells = {"c%d" % i: _cell(Q, Q, kpg=92.0, sd=50.0, games=192) for i in range(4)}
        bases = {"c%d" % i: _cell(Q, Q, kpg=100.0, sd=50.0, games=192) for i in range(4)}
        r4 = es.compute_objective(cells, bases)
        self.assertAlmostEqual(r4["constraints"]["pooled_kills_tol"], max(0.05, se))
        self.assertFalse(r4["feasible"])  # 每格 −8% 在单格容差内，但四格一致 −8% 超过池化容差
        self.assertEqual(sum(c["viol_kills"] for c in r4["by_cell"].values()), 0.0)

    def test_p37_and_saturation_constraints(self):
        base = {"a/t0": _cell(Q, Q, p37=0.25, games=192)}
        tol = max(0.05, 2 * (2 * 0.25 * 0.75 / 192) ** 0.5)
        r = es.compute_objective({"a/t0": _cell(Q, Q, p37=0.25 - tol - 0.01, games=192)}, base)
        self.assertFalse(r["feasible"])
        self.assertAlmostEqual(r["by_cell"]["a/t0"]["viol_p37"], 0.01 / tol)
        r = es.compute_objective({"a/t0": _cell(Q, Q, p37=0.25 + tol - 0.01, games=192)}, base)
        self.assertTrue(r["feasible"])
        r = es.compute_objective({"a/t0": _cell(Q, Q, satmed=3.0)}, {"a/t0": _cell(Q, Q)})
        self.assertFalse(r["feasible"])
        self.assertEqual(r["by_cell"]["a/t0"]["viol_sat"], 1.0)
        self.assertTrue(es.compute_objective({"a/t0": _cell(Q, Q, satmed=2.0)}, {"a/t0": _cell(Q, Q)})["feasible"])
        with self.assertRaises(ValueError):
            es.compute_objective({"a/t0": _cell(Q, Q, satmed=float("nan"))}, {"a/t0": _cell(Q, Q)})

    def test_energy_share_factor_and_baseline_is_feasible(self):
        base = {"a/t0": _cell(Q, Q)}
        m = {"a/t0": _cell(Q, [.10, .40, .25, .25], cpm=30.0, idle=0.0)}  # 出招更多、空转更少：不罚
        r = es.compute_objective(m, base)
        self.assertAlmostEqual(r["terms"]["share"], 0.3 * (0.1 ** 2 + 0.1 ** 2))
        self.assertEqual(r["terms"]["guard"], 0.0)
        self.assertTrue(es.compute_objective(base, base)["feasible"])

    def test_lexicographic_bound_is_checked(self):
        self.assertLess(es.feasible_upper_bound(es.DEFAULT_OBJECTIVE), es.DEFAULT_OBJECTIVE["infeasible_offset"])
        with self.assertRaises(ValueError):
            es.merged_objective({"infeasible_offset": 50.0})
        with self.assertRaises(ValueError):
            es.merged_objective({"version": 1})

    def test_cell_metrics_from_games(self):
        g = {"seed": 1, "tier": "t0", "proxy": "casual", "ticks": 3600, "kills": 30, "boss_dead": False,
             "truncated": True, "gpa": lr.gpa_for_kills(30), "boss_hits_taken": 0, "perk_picks": 0, "deployed": 0,
             "accepted": [4, 1, 10, 1], "energy": [150, 54, 140, 82],
             "rejected": {r: [0, 0, 0, 0] for r in lr.REJECT_REASONS},
             "uses": [4, 1, 10, 1], "saturated": [0, 0, 2, 1], "first_saturated_tick": [-1, -1, 3000, 100],
             "final_cost_now": [40, 54, 20, 82], "final_cost_base": [35, 54, 13, 82], "energy_max_end": 100}
        g["rejected"]["no_energy"] = [1, 0, 0, 0]
        g2 = dict(g, seed=2, kills=10, ticks=1800, boss_dead=True, truncated=False)
        m = es.cell_metrics({"games": [g, g2], "max_ticks": 3600, "energy_full_idle_ratio": 0.2})
        self.assertAlmostEqual(m["use_share"][2], 10 / 16)
        self.assertAlmostEqual(m["avg_paid"][0], 37.5)
        self.assertAlmostEqual(m["sat_share"], 3 / 16)
        self.assertEqual(m["sat_patterns_median"], 2)
        self.assertAlmostEqual(m["no_energy_rate"], 1 / 17)
        self.assertAlmostEqual(m["kills_per_min"], 40 / 1.5)
        self.assertAlmostEqual(m["kills_per_game"], 20.0)
        self.assertAlmostEqual(m["kills_sd"], 10.0)
        self.assertAlmostEqual(m["casts_per_min"], 32 / 1.5)
        self.assertAlmostEqual(m["energy_per_min"], 2 * 426 / 1.5)
        self.assertAlmostEqual(m["survival_mean_sec"], 45.0)
        self.assertTrue(m["uses_equal_accepted"])


@unittest.skipUnless(HAVE_SIM, "需要 build/native/sim.exe")
class Space(unittest.TestCase):
    def setUp(self):
        self.table = load_param_table(None)
        self.v7, _ = lr.load_v7()

    def test_ranges(self):
        base = {k: float(v) for k, v in self.v7.items()}
        # 默认键集 = 规划 P2（4 个 α + 封顶余量 + 两个强化幅度），四招基础费不搜
        self.assertEqual(set(es.search_ranges(self.table, base)), set(es.ECON_KEYS + es.PERK_KEYS))
        self.assertFalse(set(es.SEARCH_KEYS) & set(es.COST_KEYS))
        rng = es.search_ranges(self.table, base, es.SEARCH_KEYS_WITH_COSTS)
        self.assertEqual(set(rng), set(es.SEARCH_KEYS_WITH_COSTS))
        self.assertEqual(rng["ring.cost"], (25.0, 45.0))
        self.assertEqual(rng["course.cost"], (38.0, 70.0))
        self.assertEqual(rng["mine.cost"], (10.0, 16.0))
        self.assertEqual(rng["shower.cost"], (58.0, 100.0))  # 106 被 energy.max = 100 与硬上界夹住
        for k in es.ECON_KEYS[:4]:
            self.assertEqual(rng[k], (0.0, 150.0))
        self.assertEqual(rng["econ.cost_cap_margin_permille"], (0.0, 300.0))
        by = {p["key"]: p for p in self.table["params"]}
        for k, (lo, hi) in rng.items():
            self.assertGreaterEqual(lo, by[k]["hard_min"])
            self.assertLessEqual(hi, by[k]["hard_max"])

    def test_x0_is_v7_and_corners_are_legal(self):
        base = {k: float(v) for k, v in self.v7.items()}
        for keys in (es.SEARCH_KEYS, es.SEARCH_KEYS_WITH_COSTS):
            sp, rng = es.make_space(self.table, base, keys)
            self.assertEqual(canonical_params_key(sp.full_params(sp.x0())), canonical_params_key(self.v7))
            for x in (0.0, 1.0):
                vals = sp.decode([x] * sp.dim)
                for k, v in vals.items():
                    self.assertTrue(rng[k][0] - 1e-9 <= v <= rng[k][1] + 1e-9, (k, v))
                full = sp.full_params([x] * sp.dim)  # 只含与默认值不同的键
                by = {q["key"]: q for q in self.table["params"]}
                for p in PATTERNS:
                    cost = full.get(p + ".cost", by[p + ".cost"]["default"])
                    self.assertLessEqual(cost, 100)
                    if keys is es.SEARCH_KEYS:  # 默认：费用冻结在 v7
                        self.assertEqual(cost, self.v7[p + ".cost"])


@unittest.skipUnless(HAVE_EVAL, "需要 build/train-env/danmaku_eval.exe")
class Determinism(unittest.TestCase):
    def setUp(self):
        v7, _ = lr.load_v7()
        self.v7 = v7
        self.cand = dict(v7, **{"econ.ring.escalation_permille": 60, "econ.mine.escalation_permille": 90,
                                "econ.cost_cap_margin_permille": 200, "mine.cost": 15})

    def test_same_candidate_twice_is_bitwise_identical(self):
        seeds = list(range(1, 7))
        a = es.Evaluator(seeds, 2400, threads=4, per_job=4, eval_exe=EVAL_EXE, patch_version=7)
        b = es.Evaluator(seeds, 2400, threads=4, per_job=1, eval_exe=EVAL_EXE, patch_version=7)
        r1, r2, r3 = a.evaluate_many([self.cand])[0], a.evaluate_many([self.cand])[0], b.evaluate_many([self.cand])[0]
        for r in (r1, r2, r3):
            self.assertEqual(r["error"], "")
        j = [json.dumps(r["cells"], sort_keys=True) for r in (r1, r2, r3)]
        self.assertEqual(j[0], j[1])
        self.assertEqual(j[0], j[2])
        base = a.evaluate_many([self.v7])[0]["cells"]
        o1, o2 = es.compute_objective(r1["cells"], base), es.compute_objective(r3["cells"], base)
        self.assertEqual(json.dumps(o1, sort_keys=True), json.dumps(o2, sort_keys=True))
        self.assertTrue(es.compute_objective(base, base)["feasible"])
        # 涨价生效：桃李苑平均实付 > 基础费 35；v7 下平均实付恰为基础费、没有顶格
        for name, m in r1["cells"].items():
            self.assertTrue(m["uses_equal_accepted"])
            if m["accepted"][0]:
                self.assertGreater(m["avg_paid"][0], 35.0, name)
        for name, m in base.items():
            self.assertEqual(m["saturated"], [0, 0, 0, 0])
            self.assertEqual(m["sat_patterns_median"], 0)
            for i, c in enumerate((35, 54, 13, 82)):
                if m["accepted"][i]:
                    self.assertEqual(m["avg_paid"][i], c)


@unittest.skipUnless(HAVE_EVAL and HAVE_SIM, "需要 danmaku_eval.exe 与 sim.exe")
class EndToEnd(unittest.TestCase):
    # 刻意用非默认 popsize 3（默认 10、--smoke 默认 4）：续跑时不再传 --popsize，检验记录值被沿用
    FIRST = ["--smoke", "--popsize", "3", "--seeds", "4", "--max-ticks", "1800"]
    RESUME = ["--smoke", "--resume"]

    def _run(self, out, base, *extra):
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = es.main(base + ["--out", out] + list(extra))
        self.assertEqual(rc, 0, buf.getvalue())
        return buf.getvalue()

    @staticmethod
    def _rows(out):
        with open(os.path.join(out, "log.csv"), encoding="utf-8") as f:
            return [{k: v for k, v in r.items() if k not in ("elapsed_s", "sim_wall_s")} for r in csv.DictReader(f)]

    def test_resume_matches_uninterrupted(self):
        td = tempfile.mkdtemp(prefix="econ_search_test_")
        try:
            full, part, crash = (os.path.join(td, n) for n in ("full", "part", "crash"))
            self._run(full, self.FIRST, "--generations", "2", "--threads", "4")
            self._run(part, self.FIRST, "--generations", "1", "--threads", "2", "--per-job-threads", "1")
            self._run(part, self.RESUME, "--generations", "2", "--threads", "4")
            # 模拟“代中途被杀”：第 1 代写完日志但 state.pkl 丢失 → 续跑按记录的 popsize 3 重放第 1 代
            # （全部命中缓存、不重复记行；参数指纹逐个核对）
            self._run(crash, self.FIRST, "--generations", "1", "--threads", "4")
            os.remove(os.path.join(crash, "state.pkl"))
            self._run(crash, self.RESUME, "--generations", "2", "--threads", "4")
            rf, rp, rc = self._rows(full), self._rows(part), self._rows(crash)
            self.assertEqual(len(rf), 1 + 2 * 3)
            self.assertEqual(rf, rp)
            self.assertEqual(rf, rc)
            self.assertEqual({r["kind"] for r in rf}, {"baseline", "cma"})
            self.assertEqual(rf[0]["feasible"], "1")  # v7 相对自身可行
            for k in es.COST_KEYS:  # 默认键集不含基础费
                self.assertNotIn(k, rf[0])
            with open(os.path.join(full, "config.used.json"), encoding="utf-8") as f:
                cfg = json.load(f)
            self.assertEqual(cfg["search"], {"popsize": 3, "sigma0": 0.25, "seed": 1})
            self.assertEqual(cfg["objective"]["version"], es.OBJECTIVE_VERSION)
            with open(os.path.join(full, "top.json"), encoding="utf-8") as f:
                top = json.load(f)
            self.assertEqual(len(top["candidates"]), 3)
            self.assertIn("feasible", top["candidates"][0])
            self.assertTrue(os.path.isfile(os.path.join(full, "top-1.patch.json")))
            with open(os.path.join(full, "space.json"), encoding="utf-8") as f:
                self.assertNotIn("%%", f.read())
            with self.assertRaises(SystemExit):  # 续跑不允许改种子（公共随机数）
                self._run(full, self.RESUME, "--generations", "3", "--seeds", "5")
            with self.assertRaises(SystemExit):  # 续跑不允许改 CMA 设置
                self._run(full, self.RESUME, "--generations", "3", "--popsize", "4")
            with self.assertRaises(SystemExit):  # 续跑不允许改搜索键集
                self._run(full, self.RESUME, "--generations", "3", "--search-costs")
        finally:
            shutil.rmtree(td, ignore_errors=True)

    def test_replay_detects_mismatched_log(self):
        td = tempfile.mkdtemp(prefix="econ_search_test_")
        try:
            out = os.path.join(td, "x")
            self._run(out, self.FIRST, "--generations", "1", "--threads", "4")
            os.remove(os.path.join(out, "state.pkl"))
            path = os.path.join(out, "candidates.jsonl")
            with open(path, encoding="utf-8") as f:
                recs = [json.loads(line) for line in f if line.strip()]
            for r in recs:
                if r["gen"] == 0 and r["idx"] == 1:
                    r["params_key"] = "tampered"
            with open(path, "w", encoding="utf-8") as f:
                f.write("".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n" for r in recs))
            with self.assertRaises(SystemExit) as cm:
                self._run(out, self.RESUME, "--generations", "2", "--threads", "4")
            self.assertIn("不一致", str(cm.exception))
        finally:
            shutil.rmtree(td, ignore_errors=True)

    def test_old_objective_run_dir_is_rejected(self):
        td = tempfile.mkdtemp(prefix="econ_search_test_")
        try:
            out = os.path.join(td, "x")
            self._run(out, self.FIRST, "--generations", "1", "--threads", "4")
            p = os.path.join(out, "config.used.json")
            with open(p, encoding="utf-8") as f:
                cfg = json.load(f)
            cfg["objective"]["version"] = 1
            with open(p, "w", encoding="utf-8") as f:
                json.dump(cfg, f)
            with self.assertRaises(SystemExit):
                self._run(out, self.RESUME, "--generations", "2", "--threads", "4")
        finally:
            shutil.rmtree(td, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
