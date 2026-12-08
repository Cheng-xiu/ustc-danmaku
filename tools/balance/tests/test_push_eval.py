"""push 的请求格式（本地假服务器，不联网）与 danmaku_eval 的小规模集成。"""
from __future__ import annotations

import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from tools.balance import push
from tools.balance.evaluate import EvalSettings, evaluate
from tools.balance.tests.fixtures import EVAL_EXE


def assert_close(tc, a, b, path=""):
    """嵌套结构逐项相等，浮点按相对 1e-6（energy_full_idle_ratio 在评估器输出里是 6 位有效数字）。"""
    if isinstance(a, dict):
        tc.assertEqual(set(a), set(b), path)
        for k in a:
            assert_close(tc, a[k], b[k], path + "." + str(k))
    elif isinstance(a, (list, tuple)):
        tc.assertEqual(len(a), len(b), path)
        for i, (x, y) in enumerate(zip(a, b)):
            assert_close(tc, x, y, "%s[%d]" % (path, i))
    elif isinstance(a, float) or isinstance(b, float):
        tc.assertTrue(abs(a - b) <= 1e-6 * max(1.0, abs(a), abs(b)), "%s: %r != %r" % (path, a, b))
    else:
        tc.assertEqual(a, b, path)


class _Handler(BaseHTTPRequestHandler):
    seen: list = []
    versions: set = set()

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["content-length"])).decode("utf-8"))
        _Handler.seen.append({"path": self.path, "auth": self.headers.get("authorization"), "body": body})
        if self.headers.get("authorization") != "Bearer secret-token":
            code, resp = 403, {"error": {"code": "forbidden"}}
        elif body["version"] in _Handler.versions:
            code, resp = 409, {"error": {"code": "patch_exists"}}
        else:
            _Handler.versions.add(body["version"])
            code, resp = 201, {"version": body["version"], "params": len(body["params"])}
        data = json.dumps(resp).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


class TestPush(unittest.TestCase):
    def test_post(self):
        srv = HTTPServer(("127.0.0.1", 0), _Handler)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            url = "http://127.0.0.1:%d" % srv.server_address[1]
            patch = {"version": 7, "name": "教学改革第 1 版", "notes": "n", "params": [["ring.cost", 22]],
                     "evidence": {"a": 1}, "source": "auto-balance:cma-es", "extra": "dropped"}
            body = push.build_body(patch)
            self.assertNotIn("extra", body)
            code, resp = push.post_patch(url, body, "secret-token")
            self.assertEqual(code, 201)
            self.assertEqual(resp["params"], 1)
            last = _Handler.seen[-1]
            self.assertEqual(last["path"], "/api/admin/patches")
            self.assertEqual(last["body"]["name"], "教学改革第 1 版")
            self.assertEqual(push.post_patch(url, body, "secret-token")[0], 409)
            self.assertEqual(push.post_patch(url, dict(body, version=8), "wrong")[0], 403)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_build_body_rejects(self):
        with self.assertRaises(ValueError):
            push.build_body({"version": 6, "name": "x", "params": [["a", 1]]})
        with self.assertRaises(ValueError):
            push.build_body({"version": 7, "name": "", "params": [["a", 1]]})
        with self.assertRaises(ValueError):
            push.build_body({"version": 7, "name": "x", "params": []})


@unittest.skipUnless(os.path.isfile(EVAL_EXE), "需要 build/train-env/danmaku_eval.exe")
class TestEvaluateIntegration(unittest.TestCase):
    def test_small_eval_and_group_split(self):
        s = EvalSettings.from_dict({"bosses": [{"name": "skilled", "kind": "script", "preset": "skilled"}],
                                    "tiers": [{"name": "script", "model": None}], "max_ticks": 1800, "threads": 2})
        seeds = [3100001, 3100002]
        m_all, units_all = evaluate({"ring.cost": 20}, seeds, s)
        m_split, units_split = evaluate({"ring.cost": 20}, seeds, s, group_size=1, workers=2)
        self.assertEqual(len(units_all), 1)
        self.assertEqual(len(units_split), 2)
        # 按种子拆开评估后合并，指标与一次评估完全相同（汇总只用原始计数）
        assert_close(self, m_all, m_split)
        t = m_all["tiers"]["script"]
        self.assertAlmostEqual(sum(t["patterns"][p]["energy_share"] for p in ("ring", "course", "mine", "shower")), 1.0, places=6)
        self.assertNotIn("kills_3min", t)  # max_ticks 不是 3 分钟时不给三分钟击倒


if __name__ == "__main__":
    unittest.main()
