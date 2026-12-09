"""eval_watch 的模型挑选：训练结束后也要评最终导出；刚写出的模型算 pending，不能因此提前退出。"""
import unittest

from tools.train.scripts.eval_tiers import distinct_games, parse_opponent
from tools.train.scripts.eval_watch import NN_FIELDS, opponent_columns, parse_boss_model, select_models


class SelectModelsTests(unittest.TestCase):
    def setUp(self):
        self.models = {k: "m%05d" % k for k in (20, 40, 60, 80, 2280, 2289)}
        self.old = {v: 0.0 for v in self.models.values()}

    def test_alive_only_multiples(self):
        todo, pending = select_models(self.models, {40}, 40, True, self.old.get, 100.0)
        self.assertEqual([k for k, _ in todo], [80, 2280])
        self.assertEqual(pending, 0)

    def test_dead_adds_final_export(self):
        todo, pending = select_models(self.models, {40, 80, 2280}, 40, False, self.old.get, 100.0)
        self.assertEqual([k for k, _ in todo], [2289])
        self.assertEqual(pending, 0)

    def test_fresh_final_is_pending_not_dropped(self):
        mt = dict(self.old, m02289=99.0)  # 训练刚退出、最终模型 1 秒前写出
        todo, pending = select_models(self.models, {40, 80, 2280}, 40, False, mt.get, 100.0)
        self.assertEqual(todo, [])
        self.assertEqual(pending, 1)  # 调用方据此继续轮询，而不是 not alive and not todo 就退出

    def test_final_already_done(self):
        todo, pending = select_models(self.models, {40, 80, 2280, 2289}, 40, False, self.old.get, 100.0)
        self.assertEqual((todo, pending), ([], 0))



class OpponentColumnsTests(unittest.TestCase):
    """任务 TRI：eval_watch 另评 NN Boss 对手的列名与参数解析。"""

    def test_columns_presets_then_nn(self):
        cols = opponent_columns(["novice", "script"], [("b1", "x.udnn")])
        self.assertEqual(cols[0], "novice_boss_hits_mean")
        self.assertEqual(cols[-1], "nn_b1_distinct_games")
        self.assertEqual(len(cols), 2 * (len(NN_FIELDS) - 1) + len(NN_FIELDS))

    def test_columns_without_nn_unchanged(self):
        # 不给 --boss-model 时与 TR2 的 eval_presets.csv 表头相同，旧运行目录仍可续评
        self.assertNotIn("distinct", ",".join(opponent_columns(["novice", "casual", "skilled", "script"], [])))

    def test_parse_boss_model(self):
        lab, path = parse_boss_model("b1=tools/train/runs/tiers/boss_b1_02560.udnn")
        self.assertEqual(lab, "b1")
        self.assertTrue(path.replace("\\", "/").endswith("tools/train/runs/tiers/boss_b1_02560.udnn"))
        self.assertEqual(parse_boss_model("a/boss_00020.udnn")[0], "boss_00020")
        with self.assertRaises(SystemExit):
            parse_boss_model("b 1=x.udnn")

    def test_parse_opponent_and_distinct(self):
        self.assertEqual(parse_opponent("casual"), ("casual", "casual", None))
        self.assertEqual(parse_opponent("b1=x.udnn"), ("b1", None, "x.udnn"))
        g = [{"ticks": 10, "kills": 1, "boss_hits": 2}, {"ticks": 10, "kills": 1, "boss_hits": 2},
             {"ticks": 11, "kills": 1, "boss_hits": 2}]
        self.assertEqual(distinct_games(g), 2)


if __name__ == "__main__":
    unittest.main()
