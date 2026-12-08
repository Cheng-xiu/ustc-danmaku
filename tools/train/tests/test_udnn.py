"""UDNN1 读写与前向的单元测试。运行：python -m unittest tools.train.tests.test_udnn"""
import os
import struct
import tempfile
import unittest

import numpy as np

from tools.train import udnn


class UdnnTests(unittest.TestCase):
    def test_roundtrip_file_and_bytes(self):
        m = udnn.random_model(1, 30, [12, 8], [9, 5], seed=1)
        data = udnn.pack_udnn(m)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "m.udnn")
            data2 = udnn.write_udnn(p, m.role, m.feature_version, m.obs_dim, m.hidden, m.heads, m.layers)
            self.assertEqual(data, data2)
            m2 = udnn.read_udnn(p)
        self.assertEqual(udnn.pack_udnn(m2), data)

    def test_header_size_and_layout(self):
        m = udnn.random_model(0, 4, [3], [2], seed=2)
        data = udnn.pack_udnn(m)
        self.assertEqual(len(data), 68 + 4 * (3 * 4 + 3 + 2 * 3 + 2))
        self.assertEqual(struct.unpack_from("<II", data, 0), (0x4E4E4455, 1))

    def test_forward_hand(self):
        W1 = np.array([[1, -1], [2, 0.5]], np.float32)
        b1 = np.array([0, -1], np.float32)
        Wh = np.array([[1, 1], [-1, 3]], np.float32)
        bh = np.array([0.5, 0], np.float32)
        m = udnn.read_udnn(udnn.write_udnn(None, 0, 1, 2, [2], [2], [(W1, b1), (Wh, bh)]))
        out = udnn.forward(m, np.array([1, 2], np.float32))[0]
        np.testing.assert_allclose(out, [2.5, 6.0])
        batch = udnn.forward(m, np.array([[1, 2], [1, 2]], np.float32))[0]
        self.assertEqual(batch.shape, (2, 2))

    def test_argmax_tie(self):
        self.assertEqual(int(udnn.argmax_first([3.0, 3.0, 1.0])), 0)

    def test_rejects_bad(self):
        m = udnn.random_model(0, 4, [3], [2], seed=2)
        data = udnn.pack_udnn(m)
        for bad in (b"", data[:-4], data + b"\0\0\0\0"):
            with self.assertRaises(udnn.UdnnError):
                udnn.read_udnn(bad)

        def patch(i, v):
            a = list(struct.unpack_from("<17I", data, 0))
            a[i] = v
            return struct.pack("<17I", *a) + data[68:]
        for i, v in [(0, 1), (1, 2), (2, 2), (5, 0), (5, 4), (9, 0), (9, 4), (13, 1), (16, 1)]:
            with self.assertRaises(udnn.UdnnError, msg="idx %d" % i):
                udnn.read_udnn(patch(i, v))

    def test_rejects_bad_params(self):
        with self.assertRaises(udnn.UdnnError):
            udnn.random_model(0, 4, [], [2], seed=1)
        with self.assertRaises(udnn.UdnnError):
            udnn.random_model(0, 4, [1, 1, 1, 1], [2], seed=1)
        with self.assertRaises(udnn.UdnnError):
            udnn.write_udnn(None, 0, 1, 2, [2], [2],
                            [(np.zeros((3, 2)), np.zeros(3)), (np.zeros((2, 2)), np.zeros(2))])

    def test_vectors(self):
        m = udnn.random_model(1, 20, [8, 8], [5, 9], seed=3)
        obs, lg = udnn.make_test_vectors(m, 10, 5)
        self.assertEqual(obs.shape, (10, 20))
        self.assertEqual(lg.shape, (10, 14))
        o2, l2 = udnn.read_vectors(udnn.pack_vectors(obs, lg))
        self.assertTrue(np.array_equal(obs, o2) and np.array_equal(lg, l2))
        np.testing.assert_allclose(lg[3], np.concatenate(udnn.forward(m, obs[3])), atol=1e-5)  # 单样本与批量 BLAS 求和顺序不同，差约 1e-6

    def test_seq_order_matches_scalar_float32_loop(self):
        # 逐元素标量 float32 循环（等价于 C 的 s=b; s+=w*x）应与 order='seq' 逐位一致
        m = udnn.random_model(0, 9, [6, 5], [4], seed=11)
        x = np.random.RandomState(4).uniform(-1, 1, 9).astype(np.float32)
        a = x
        for W, b in m.layers[:2]:
            nxt = []
            for r in range(W.shape[0]):
                s = np.float32(b[r])
                for c in range(W.shape[1]):
                    s = np.float32(s + np.float32(W[r, c] * a[c]))
                nxt.append(max(s, np.float32(0)))
            a = np.array(nxt, np.float32)
        W, b = m.layers[2]
        ref = []
        for r in range(W.shape[0]):
            s = np.float32(b[r])
            for c in range(W.shape[1]):
                s = np.float32(s + np.float32(W[r, c] * a[c]))
            ref.append(s)
        got = udnn.forward(m, x, order="seq")[0]
        self.assertTrue(np.array_equal(got, np.array(ref, np.float32)))
        np.testing.assert_allclose(got, udnn.forward(m, x)[0], atol=1e-5)
        with self.assertRaises(udnn.UdnnError):
            udnn.forward(m, x, order="x")

    def test_rejects_nonfinite(self):
        m = udnn.random_model(0, 4, [3], [2], seed=2)
        m.layers[0][0][0, 0] = np.nan
        with self.assertRaises(udnn.UdnnError):
            udnn.pack_udnn(m)
        m = udnn.random_model(0, 4, [3], [2], seed=2)
        data = bytearray(udnn.pack_udnn(m))
        struct.pack_into("<f", data, 68, float("inf"))
        with self.assertRaises(udnn.UdnnError):
            udnn.read_udnn(bytes(data))

    def test_independent_struct_parse(self):
        m = udnn.random_model(1, 6, [4, 3], [5, 2], seed=5, feature_version=7)
        data = udnn.pack_udnn(m)
        self.assertEqual(struct.unpack_from("<17I", data, 0),
                         (0x4E4E4455, 1, 1, 7, 6, 2, 4, 3, 0, 2, 5, 2, 0, 0, 0, 0, 0))
        off = 68
        for W, b in m.layers:
            n = W.size
            self.assertEqual(struct.unpack_from("<%df" % n, data, off), tuple(W.reshape(-1).tolist()))
            off += 4 * n
            self.assertEqual(struct.unpack_from("<%df" % len(b), data, off), tuple(b.tolist()))
            off += 4 * len(b)
        self.assertEqual(off, len(data))

    def test_deterministic(self):
        a = udnn.pack_udnn(udnn.random_model(0, 10, [6], [3], seed=9))
        b = udnn.pack_udnn(udnn.random_model(0, 10, [6], [3], seed=9))
        self.assertEqual(a, b)


if __name__ == "__main__":
    unittest.main()
