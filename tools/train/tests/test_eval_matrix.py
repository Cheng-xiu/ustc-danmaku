"""eval_matrix 纯函数测试（任务 stalemate-matrix）。数据全部是 AI 虚拟玩家对局，不是真人数据。

覆盖：label=path 解析、补丁加载与版本、结果签名去重、unsupported cell、逐局数组规范与汇总数字、
波次推导、deploy 口径僵局判定、tier metrics 抽取（逐招与能量）、deploy/rand0.25 路径比值报警。
运行：.venv/Scripts/python.exe -m unittest tools.train.tests.test_eval_matrix -v
"""
import json
import os
import tempfile
import unittest

from tools.train.scripts.eval_matrix import (
    DATA_SOURCE,
    PATH_RATIO_HIGH,
    PATH_RATIO_LOW,
    STALEMATE_DISTINCT_LIMIT,
    annotate_path_ratios,
    deploy_stalemate,
    distinct_games,
    game_signature,
    load_patch,
    make_cell,
    metrics_fields,
    parse_boss_spec,
    parse_modes,
    parse_tiers,
    per_game_arrays,
    unsupported_cell,
    wave_start_deployed,
    waves_cleared_from_deployed,
)


def deploy_game(kills=1, ticks=10800, dead=False, boss_hits=5, perk_picks=2, deployed=3,
                accepted=(1, 2, 3, 4)):
    return {"kills": kills, "ticks": ticks, "boss_dead": dead, "boss_hits_taken": boss_hits,
            "perk_picks": perk_picks, "deployed": deployed, "accepted": list(accepted)}


def env_game(kills=1, ticks=10800, dead=False, boss_hits=5, student_hits=7, perk_picks=2,
             deployed=3, use=(1, 2, 3, 4)):
    return {"kills": kills, "ticks": ticks, "boss_dead": dead, "boss_hits": boss_hits,
            "student_hits": student_hits, "perk_picks": perk_picks, "deployed": deployed,
            "use_ring": use[0], "use_course": use[1], "use_mine": use[2], "use_shower": use[3]}


def pattern_metric(n):
    return {"accepted": n, "use_share": 0.25, "energy_spent": 25 * n, "energy_share": 0.25,
            "kills": n, "hits": 2 * n, "bullets": 10 * n, "kills_per_energy": 0.04,
            "attempts": n,
            "rejected": {"no_energy": 1, "busy": 2, "geometry": 3, "no_target": 4},
            "reject_rate": {"no_energy": 0.1, "busy": 0.2, "geometry": 0.3, "no_target": 0.4,
                            "total": 1.0}}


def deploy_metrics():
    """与 danmaku_eval tier metrics 同形的片段：每招 accepted 1/3/2/4，能量合计 250。"""
    names = ("ring", "course", "mine", "shower")
    return {"games": 1, "energy_full_idle_ratio": 0.0125, "energy_spent_total": 250,
            "patterns": {p: pattern_metric(n) for p, n in zip(names, (1, 3, 2, 4))}}


class ParseBossSpecTests(unittest.TestCase):
    def test_label_path(self):
        self.assertEqual(parse_boss_spec("b2=tools/train/runs/boss-b2/models/boss_02289.udnn"),
                         ("b2", "tools/train/runs/boss-b2/models/boss_02289.udnn"))

    def test_split_at_first_equals_only(self):
        # 路径里可以再出现 '='，只按第一个 '=' 切分
        self.assertEqual(parse_boss_spec("b2=C:/models/a=b.udnn"), ("b2", "C:/models/a=b.udnn"))

    def test_strip_whitespace(self):
        self.assertEqual(parse_boss_spec("  b2 = tools/x.udnn  "), ("b2", "tools/x.udnn"))

    def test_missing_equals(self):
        with self.assertRaises(ValueError):
            parse_boss_spec("b2.udnn")

    def test_empty_label_or_path(self):
        with self.assertRaises(ValueError):
            parse_boss_spec("=tools/x.udnn")
        with self.assertRaises(ValueError):
            parse_boss_spec("b2=")
        with self.assertRaises(ValueError):
            parse_boss_spec("   =   ")

    def test_non_string(self):
        with self.assertRaises(ValueError):
            parse_boss_spec(None)


class LoadPatchTests(unittest.TestCase):
    def _write(self, td, name, obj):
        path = os.path.join(td, name)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)
        return path

    def test_version_and_params_list(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write(td, "patch_v7.json", {"version": 7, "params": [["ring.cost", 35],
                                                                          ["ring.bullet_speed", 390.0]]})
            patch = load_patch(p)
        self.assertEqual(patch["version"], 7)
        self.assertEqual(patch["label"], "v7")
        self.assertEqual(patch["params"], [["ring.cost", 35], ["ring.bullet_speed", 390.0]])

    def test_params_object_normalized_to_pairs(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write(td, "p.json", {"version": 8, "params": {"course.cost": 54}})
            patch = load_patch(p)
        self.assertEqual(patch["label"], "v8")
        self.assertEqual(patch["params"], [["course.cost", 54]])

    def test_version_already_prefixed(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write(td, "p.json", {"version": "v9", "params": []})
            self.assertEqual(load_patch(p)["label"], "v9")

    def test_missing_version_falls_back_to_filename(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write(td, "patch_custom.json", {"params": []})
            patch = load_patch(p)
        self.assertEqual(patch["label"], "patch_custom")
        self.assertIsNone(patch["version"])

    def test_missing_params_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write(td, "p.json", {"version": 7})
            with self.assertRaises(ValueError):
                load_patch(p)

    def test_non_object_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write(td, "p.json", [1, 2, 3])
            with self.assertRaises(ValueError):
                load_patch(p)

    def test_bad_pair_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write(td, "p.json", {"version": 7, "params": [["only-key"]]})
            with self.assertRaises(ValueError):
                load_patch(p)


class SignatureTests(unittest.TestCase):
    def test_identical_games_dedupe(self):
        self.assertEqual(distinct_games([deploy_game(), deploy_game()]), 1)

    def test_signature_is_rounded_to_four_decimals(self):
        a = {"ticks": 100.00001, "kills": 1}
        b = {"ticks": 100.00002, "kills": 1}
        self.assertEqual(game_signature(a, ("ticks", "kills")),
                         game_signature(b, ("ticks", "kills")))
        self.assertEqual(distinct_games([a, b], ("ticks", "kills")), 1)

    def test_visible_difference_counts(self):
        self.assertNotEqual(game_signature({"kills": 1}, ("kills",)),
                            game_signature({"kills": 2}, ("kills",)))

    def test_missing_keys_are_skipped(self):
        # 部署口径没有 student_hits；ENV 签名遇到缺键应跳过而不是报错
        games = [deploy_game(), deploy_game()]
        self.assertEqual(distinct_games(games, ("kills", "student_hits")), 1)

    def test_bool_and_int_signature_match(self):
        self.assertEqual(game_signature({"boss_dead": True}, ("boss_dead",)),
                         game_signature({"boss_dead": 1}, ("boss_dead",)))

    def test_order_does_not_matter(self):
        g1, g2 = deploy_game(kills=1), deploy_game(kills=2)
        self.assertEqual(distinct_games([g1, g2]), distinct_games([g2, g1]))


class WaveScheduleTests(unittest.TestCase):
    def test_wave_start_targets(self):
        # 首波 3，再 4→8，之后每波 +8
        self.assertEqual([wave_start_deployed(w) for w in range(1, 9)],
                         [3, 7, 12, 18, 25, 33, 41, 49])
        self.assertEqual(wave_start_deployed(0), 0)

    def test_waves_cleared_boundaries(self):
        cases = {0: 0, 2: 0, 3: 0, 6: 0, 7: 1, 11: 1, 12: 2, 18: 3, 20: 3,
                 25: 4, 33: 5, 40: 5, 41: 6, 49: 7}
        for deployed, want in cases.items():
            self.assertEqual(waves_cleared_from_deployed(deployed), want, deployed)

    def test_none_deployed(self):
        self.assertIsNone(waves_cleared_from_deployed(None))


class PerGameArraysTests(unittest.TestCase):
    def test_deploy_mapping(self):
        out = per_game_arrays([deploy_game(kills=3, ticks=9000, dead=True, boss_hits=11,
                                           perk_picks=4, accepted=(5, 6, 7, 8))], "deploy")
        self.assertEqual(out["kills"], [3])
        self.assertEqual(out["ticks"], [9000])
        self.assertEqual(out["boss_dead"], [1])
        self.assertEqual(out["boss_hits_taken"], [11])
        self.assertIsNone(out["student_hits"])
        self.assertEqual(out["perk_picks"], [4])
        self.assertEqual(out["accepted"], [[5, 6, 7, 8]])
        self.assertEqual(out["deployed"], [3])
        self.assertEqual(out["waves_cleared"], [0])

    def test_deploy_waves_cleared_from_deployed(self):
        out = per_game_arrays([deploy_game(deployed=d) for d in (3, 7, 12, 20, 33)], "deploy")
        self.assertEqual(out["deployed"], [3, 7, 12, 20, 33])
        self.assertEqual(out["waves_cleared"], [0, 1, 2, 3, 5])

    def test_deploy_missing_deployed_is_null(self):
        g = deploy_game()
        del g["deployed"]
        out = per_game_arrays([g], "deploy")
        self.assertEqual(out["deployed"], [None])
        self.assertEqual(out["waves_cleared"], [None])

    def test_env_mapping(self):
        out = per_game_arrays([env_game(kills=2, boss_hits=9, student_hits=13, use=(1, 0, 2, 3))],
                              "rand0.25")
        self.assertEqual(out["boss_hits_taken"], [9])
        self.assertEqual(out["student_hits"], [13])
        self.assertEqual(out["accepted"], [[1, 0, 2, 3]])

    def test_sample_uses_same_mapping(self):
        self.assertEqual(per_game_arrays([env_game()], "sample"),
                         per_game_arrays([env_game()], "rand0.25"))

    def test_unknown_mode_rejected(self):
        with self.assertRaises(ValueError):
            per_game_arrays([deploy_game()], "magic")


class StalemateTests(unittest.TestCase):
    def test_true_on_first_wave_lock(self):
        # 任务给的反例：deployed=[3,3,3]、distinct=1 → true
        games = [deploy_game(deployed=3) for _ in range(3)]
        cell = make_cell("r02", "v8", "t4", "deploy", games)
        self.assertEqual(cell["distinct_games"], 1)
        self.assertEqual(cell["per_game"]["deployed"], [3, 3, 3])
        self.assertEqual(cell["per_game"]["waves_cleared"], [0, 0, 0])
        self.assertTrue(cell["stalemate"])

    def test_false_when_distinct_large(self):
        # 任务给的反例：deployed=[3,7,12]、distinct=20 → false
        self.assertFalse(deploy_stalemate(20, [3, 7, 12], [0, 1, 2]))
        games = [deploy_game(kills=i, deployed=(3, 7, 12)[i % 3]) for i in range(20)]
        cell = make_cell("r02", "v8", "t4", "deploy", games)
        self.assertEqual(cell["distinct_games"], 20)
        self.assertFalse(cell["stalemate"])

    def test_false_when_waves_progress_with_few_distinct(self):
        games = [deploy_game(deployed=d) for d in (7, 12, 18)]
        cell = make_cell("r02", "v8", "t4", "deploy", games)
        self.assertEqual(cell["distinct_games"], 3)  # deployed 在签名里，3 种部署数即 3 种结果
        self.assertLess(cell["distinct_games"], STALEMATE_DISTINCT_LIMIT)
        self.assertEqual(cell["per_game"]["waves_cleared"], [1, 2, 3])
        self.assertFalse(cell["stalemate"])

    def test_distinct_boundary(self):
        self.assertTrue(deploy_stalemate(STALEMATE_DISTINCT_LIMIT - 1, [3, 3, 3], [0, 0, 0]))
        self.assertFalse(deploy_stalemate(STALEMATE_DISTINCT_LIMIT, [3, 3, 3], [0, 0, 0]))

    def test_true_when_waves_all_zero_even_if_deployed_odd(self):
        # 部署数不在首波目标上、但已清波数全 0：按“要么”条款仍判僵局
        self.assertTrue(deploy_stalemate(2, [3, 4], [0, 0]))

    def test_none_when_deployed_missing(self):
        g = deploy_game()
        del g["deployed"]
        cell = make_cell("r02", "v8", "t4", "deploy", [g])
        self.assertIsNone(cell["stalemate"])
        self.assertIn("deployed", cell["per_game_missing"])
        self.assertIn("waves_cleared", cell["per_game_missing"])

    def test_env_modes_are_null(self):
        for mode in ("rand0.25", "sample"):
            cell = make_cell("b2", "v7", "t4", mode, [env_game()])
            self.assertIsNone(cell["stalemate"])

    def test_no_deployed_list(self):
        self.assertIsNone(deploy_stalemate(1, None, None))


class MetricsFieldsTests(unittest.TestCase):
    def test_extracts_patterns_and_energy(self):
        patterns, idle, spent, missing = metrics_fields(deploy_metrics())
        self.assertEqual(missing, [])
        self.assertEqual(list(patterns), ["ring", "course", "mine", "shower"])
        self.assertEqual(patterns["course"], {
            "accepted": 3, "bullets": 30, "hits": 6, "kills": 3, "energy_spent": 75,
            "kills_per_energy": 0.04,
            "rejected": {"no_energy": 1, "busy": 2, "geometry": 3, "no_target": 4}})
        self.assertEqual(idle, 0.0125)
        self.assertEqual(spent, 250)

    def test_missing_metrics_is_null_and_registered(self):
        patterns, idle, spent, missing = metrics_fields(None)
        self.assertIsNone(patterns)
        self.assertIsNone(idle)
        self.assertIsNone(spent)
        self.assertEqual(missing, ["patterns", "energy_full_idle_ratio", "energy_spent_total"])

    def test_partial_fields_are_null_and_registered(self):
        m = deploy_metrics()
        del m["patterns"]["ring"]["hits"]
        del m["energy_spent_total"]
        patterns, idle, spent, missing = metrics_fields(m)
        self.assertIsNone(patterns["ring"]["hits"])
        self.assertEqual(patterns["course"]["accepted"], 3)
        self.assertEqual(idle, 0.0125)
        self.assertIsNone(spent)
        self.assertIn("patterns.ring.hits", missing)
        self.assertIn("energy_spent_total", missing)
        self.assertNotIn("energy_full_idle_ratio", missing)


class MakeCellTests(unittest.TestCase):
    def test_deploy_cell_numbers(self):
        games = [deploy_game(kills=10, ticks=3600, dead=False),
                 deploy_game(kills=20, ticks=3600, dead=True)]
        cell = make_cell("b2", "v7", "t4", "deploy", games)
        self.assertEqual(cell["games"], 2)
        self.assertEqual(cell["distinct_games"], 2)
        self.assertAlmostEqual(cell["kills_per_min"], 15.0)
        self.assertAlmostEqual(cell["boss_dead_rate"], 0.5)
        self.assertAlmostEqual(cell["kills_3min_median"], 15.0)
        self.assertEqual(cell["per_game_missing"],
                         ["student_hits", "patterns", "energy_full_idle_ratio", "energy_spent_total"])
        self.assertIsNone(cell["patterns"])
        self.assertIsNone(cell["energy_full_idle_ratio"])
        self.assertIsNone(cell["energy_spent_total"])
        self.assertTrue(cell["stalemate"])
        json.dumps(cell, ensure_ascii=False)  # 可直接写进 UTF-8 JSON

    def test_deploy_cell_with_metrics(self):
        cell = make_cell("r02", "v8", "t4", "deploy", [deploy_game()], deploy_metrics())
        self.assertEqual(cell["per_game_missing"], ["student_hits"])
        self.assertEqual(cell["patterns"]["shower"]["accepted"], 4)
        self.assertEqual(cell["patterns"]["ring"]["rejected"]["no_target"], 4)
        self.assertEqual(cell["energy_full_idle_ratio"], 0.0125)
        self.assertEqual(cell["energy_spent_total"], 250)
        json.dumps(cell, ensure_ascii=False)

    def test_env_cell_has_no_missing_note(self):
        cell = make_cell("b2", "v7", "t4", "rand0.25", [env_game(), env_game(kills=3)])
        self.assertNotIn("per_game_missing", cell)
        self.assertNotIn("patterns", cell)
        self.assertNotIn("energy_spent_total", cell)
        self.assertIsNone(cell["stalemate"])
        self.assertEqual(cell["per_game"]["student_hits"][0], 7)

    def test_short_ticks_sum(self):
        # 权重是总击倒/总时长，不是每局比值的平均：4 击倒/30 秒 + 2 击倒/90 秒 = 6/2 分钟
        games = [deploy_game(kills=4, ticks=1800), deploy_game(kills=2, ticks=5400)]
        cell = make_cell("b2", "v7", "t4", "deploy", games)
        self.assertAlmostEqual(cell["kills_per_min"], 3.0)

    def test_empty_games_rejected(self):
        with self.assertRaises(ValueError):
            make_cell("b2", "v7", "t4", "deploy", [])


class PathRatioTests(unittest.TestCase):
    def _cell(self, mode, kpm, boss="r02", patch="v8", tier="t4"):
        return {"boss": boss, "patch": patch, "tier": tier, "mode": mode, "kills_per_min": kpm}

    def test_ratio_written_to_both_cells_without_mismatch(self):
        cells = [self._cell("deploy", 3.0), self._cell("rand0.25", 4.0)]
        problems = annotate_path_ratios(cells)
        self.assertEqual(cells[0]["path_ratio"], 0.75)
        self.assertEqual(cells[1]["path_ratio"], 0.75)
        self.assertFalse(cells[0]["path_mismatch"])
        self.assertFalse(cells[1]["path_mismatch"])
        self.assertEqual(problems, [])

    def test_low_ratio_flags_mismatch(self):
        cells = [self._cell("deploy", 1.0), self._cell("rand0.25", 4.0)]
        problems = annotate_path_ratios(cells)
        self.assertEqual(cells[0]["path_ratio"], 0.25)
        self.assertTrue(cells[0]["path_mismatch"])
        self.assertTrue(cells[1]["path_mismatch"])
        self.assertEqual([p["kind"] for p in problems], ["path_mismatch"])
        self.assertEqual(problems[0]["path_ratio"], 0.25)
        self.assertEqual(problems[0]["boss"], "r02")
        self.assertEqual(problems[0]["patch"], "v8")
        self.assertEqual(problems[0]["tier"], "t4")

    def test_high_ratio_flags_mismatch(self):
        cells = [self._cell("deploy", 5.0), self._cell("rand0.25", 1.0)]
        problems = annotate_path_ratios(cells)
        self.assertEqual(cells[0]["path_ratio"], 5.0)
        self.assertTrue(cells[0]["path_mismatch"])
        self.assertEqual([p["kind"] for p in problems], ["path_mismatch"])

    def test_thresholds_are_strict(self):
        for ratio, want in ((PATH_RATIO_LOW, False), (PATH_RATIO_HIGH, False),
                            (PATH_RATIO_LOW - 0.001, True), (PATH_RATIO_HIGH + 0.001, True)):
            cells = [self._cell("deploy", ratio), self._cell("rand0.25", 1.0)]
            annotate_path_ratios(cells)
            self.assertEqual(cells[0]["path_mismatch"], want, ratio)

    def test_needs_both_modes(self):
        cells = [self._cell("deploy", 1.0)]
        self.assertEqual(annotate_path_ratios(cells), [])
        self.assertNotIn("path_ratio", cells[0])
        self.assertNotIn("path_mismatch", cells[0])

    def test_pairing_key_includes_boss_patch_tier(self):
        cells = [self._cell("deploy", 1.0), self._cell("rand0.25", 1.0, patch="v7")]
        self.assertEqual(annotate_path_ratios(cells), [])
        self.assertNotIn("path_ratio", cells[0])
        self.assertNotIn("path_ratio", cells[1])

    def test_sample_does_not_pair(self):
        cells = [self._cell("deploy", 1.0), self._cell("sample", 1.0)]
        self.assertEqual(annotate_path_ratios(cells), [])
        self.assertNotIn("path_ratio", cells[0])

    def test_unsupported_cell_breaks_pair(self):
        cells = [self._cell("deploy", 1.0),
                 {"boss": "r02", "patch": "v8", "tier": "t4", "mode": "rand0.25",
                  "unsupported": True, "reason": "学生模型不存在"}]
        self.assertEqual(annotate_path_ratios(cells), [])
        self.assertNotIn("path_ratio", cells[0])

    def test_zero_rand_kpm_is_undefined(self):
        cells = [self._cell("deploy", 2.0), self._cell("rand0.25", 0.0)]
        problems = annotate_path_ratios(cells)
        self.assertIsNone(cells[0]["path_ratio"])
        self.assertIsNone(cells[0]["path_mismatch"])
        self.assertIsNone(cells[1]["path_ratio"])
        self.assertEqual([p["kind"] for p in problems], ["path_ratio_undefined"])
        self.assertEqual(problems[0]["kills_per_min_rand0.25"], 0.0)


class UnsupportedCellTests(unittest.TestCase):
    def test_shape(self):
        cell = unsupported_cell("b2", "v7", "t0", "sample", "脚本学生装不进训练环境")
        self.assertEqual(cell["boss"], "b2")
        self.assertEqual(cell["patch"], "v7")
        self.assertEqual(cell["tier"], "t0")
        self.assertEqual(cell["mode"], "sample")
        self.assertTrue(cell["unsupported"])
        self.assertIsNone(cell["stalemate"])
        self.assertEqual(cell["reason"], "脚本学生装不进训练环境")
        self.assertNotIn("games", cell)
        self.assertNotIn("per_game", cell)
        json.dumps(cell, ensure_ascii=False)

    def test_reason_is_string(self):
        self.assertIsInstance(unsupported_cell("b", "v7", "t0", "sample", 123)["reason"], str)


class ParseTiersTests(unittest.TestCase):
    def test_basic(self):
        self.assertEqual(parse_tiers("t0,t2,t4"), ["t0", "t2", "t4"])

    def test_dedupe_keeps_order(self):
        self.assertEqual(parse_tiers("t4, t0,t4"), ["t4", "t0"])

    def test_empty(self):
        self.assertEqual(parse_tiers(""), [])

    def test_unknown_rejected(self):
        with self.assertRaises(ValueError):
            parse_tiers("t0,t9")


class ParseModesTests(unittest.TestCase):
    def test_empty_means_none_skipped(self):
        self.assertEqual(parse_modes(""), set())
        self.assertEqual(parse_modes(None), set())

    def test_subset(self):
        self.assertEqual(parse_modes("deploy, rand0.25"), {"deploy", "rand0.25"})

    def test_unknown_rejected(self):
        with self.assertRaises(ValueError):
            parse_modes("deploy,cheat")


class DataSourceTests(unittest.TestCase):
    def test_marks_ai_not_human(self):
        self.assertEqual(DATA_SOURCE, "AI virtual players (danmaku_eval / training env), not human data")
        self.assertIn("not human", DATA_SOURCE)


if __name__ == "__main__":
    unittest.main()
