"""验证代理补充：假实现跑完整 3 轮，并在第 2 轮搜索之后、留出之前中断，再 --resume。"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
from test_iterate import (BALANCED, SIG, SKEWED, FakeShipper, FakeSteps, RunnerTests, ev, it, read_json)  # noqa: E402


class HoldoutBoom(FakeSteps):
    armed = True

    def holdout(self, ctx, search):
        if self.armed and ctx.k == 2:
            self.armed = False
            raise KeyboardInterrupt("holdout")
        return super().holdout(ctx, search)


class ThreeRoundResume(RunnerTests):
    __test__ = True
    def test_three_rounds_with_midround_interrupt(self):
        evs = [ev(SKEWED), ev((0.1, 0.5, 0.2, 0.2)), ev(BALANCED)]
        st1 = HoldoutBoom(self.tmp, evs, [SIG, SIG])
        with self.assertRaises(KeyboardInterrupt):
            self.runner(st1).run()
        self.assertEqual([c[0] for c in st1.calls if c[1] == 2], ["adapt", "evaluate", "search"])
        st2 = FakeSteps(self.tmp, evs, [SIG, SIG])
        st2.holdouts = [SIG, SIG]
        fin = self.runner(st2).run(resume=True)
        calls2 = [c[0] for c in st2.calls if c[1] == 2]
        self.assertEqual(calls2, ["holdout", "make_patch"])          # 第 2 轮适应/评估/搜索不重做
        self.assertEqual([c[0] for c in st2.calls if c[1] == 3], ["adapt", "evaluate"])
        self.assertEqual(fin["stop_reason"], "converged")
        self.assertEqual(fin["final_patch"]["version"], 8)
        self.assertEqual(fin["ship"].get("result", fin["ship"].get("auto_ship")) in (False, "disabled"), True)


if __name__ == "__main__":
    unittest.main()
