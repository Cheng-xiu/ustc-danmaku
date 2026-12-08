"""UDNN1 模型格式读写、numpy 参考前向与测试向量生成（契约 §3.7）。

格式（小端，头部共 17 个 u32 = 68 字节）：
  magic=0x4E4E4455, version=1, role(0 学生/1 Boss), feature_version, obs_dim,
  n_hidden(1..3), hidden[3], n_heads(1..3), head_dim[3], reserved[4]（全 0）
随后依次为每个隐藏层的 W[out*in]（行主序 float32）与 b[out]，再依次为每个头的 W、b。
隐藏层 ReLU；每个头输出 logits；argmax 并列取最小下标。
未使用的 hidden/head_dim 槽按 0 写出，读取时要求为 0。

用法：
  python -m tools.train.udnn selftest
  python -m tools.train.udnn gen-random --out m.udnn [--role 0] [--obs-dim 64] [--hidden 32,16] [--heads 9] [--seed 1]
  python -m tools.train.udnn gen-vectors --model m.udnn --out v.bin [--n 64] [--seed 1] [--json]
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
from dataclasses import dataclass, field
from typing import List, Sequence, Tuple, Union

import numpy as np

MAGIC = 0x4E4E4455
VERSION = 1
HEADER_U32 = 17
HEADER_BYTES = HEADER_U32 * 4
ROLE_STUDENT = 0
ROLE_BOSS = 1
MAX_BYTES = 1 << 20  # 与 C 侧 AI_MODEL_MAX_BYTES 一致

# 测试向量文件：u32 magic("UDTV"), u32 version=1, u32 n, u32 obs_dim, u32 total_logits,
# 随后 obs float32[n*obs_dim]，再 logits float32[n*total_logits]（各头 logits 按头顺序拼接）。
VEC_MAGIC = 0x56544455
VEC_VERSION = 1
VEC_HEADER_BYTES = 20


class UdnnError(ValueError):
    """UDNN1 格式错误。"""


@dataclass
class Model:
    role: int
    feature_version: int
    obs_dim: int
    hidden: List[int]
    heads: List[int]
    # layers：先各隐藏层再各输出头，每项 (W[out,in], b[out])，float32
    layers: List[Tuple[np.ndarray, np.ndarray]] = field(default_factory=list)

    def layer_shapes(self) -> List[Tuple[int, int]]:
        """每层 (out, in)。"""
        shapes = []
        prev = self.obs_dim
        for h in self.hidden:
            shapes.append((h, prev))
            prev = h
        for d in self.heads:
            shapes.append((d, prev))
        return shapes


def _check_header(role, obs_dim, hidden, heads):
    if role not in (ROLE_STUDENT, ROLE_BOSS):
        raise UdnnError("role 必须为 0 或 1")
    if not (1 <= len(hidden) <= 3):
        raise UdnnError("n_hidden 必须在 1..3")
    if not (1 <= len(heads) <= 3):
        raise UdnnError("n_heads 必须在 1..3")
    if obs_dim < 1 or any(h < 1 for h in hidden) or any(d < 1 for d in heads):
        raise UdnnError("维度必须为正")
    for v in [obs_dim, *hidden, *heads]:
        if v > 0xFFFFFFFF:
            raise UdnnError("维度超出 u32")


def _normalize_weights(shapes, weights):
    if len(weights) != len(shapes):
        raise UdnnError("权重层数应为 %d，实际 %d" % (len(shapes), len(weights)))
    layers = []
    for i, ((o, n), (W, b)) in enumerate(zip(shapes, weights)):
        W = np.ascontiguousarray(W, dtype=np.float32)
        b = np.ascontiguousarray(b, dtype=np.float32)
        if W.shape != (o, n) or b.shape != (o,):
            raise UdnnError("第 %d 层形状应为 W(%d,%d) b(%d)，实际 W%s b%s"
                            % (i, o, n, o, W.shape, b.shape))
        if not (np.isfinite(W).all() and np.isfinite(b).all()):
            raise UdnnError("第 %d 层含 NaN/Inf 权重" % i)
        layers.append((W, b))
    return layers


def make_model(role, feature_version, obs_dim, hidden, heads, weights) -> Model:
    hidden, heads = [int(x) for x in hidden], [int(x) for x in heads]
    _check_header(role, obs_dim, hidden, heads)
    m = Model(int(role), int(feature_version), int(obs_dim), hidden, heads)
    m.layers = _normalize_weights(m.layer_shapes(), weights)
    return m


def pack_udnn(model: Model) -> bytes:
    """Model -> 字节。"""
    _check_header(model.role, model.obs_dim, model.hidden, model.heads)
    layers = _normalize_weights(model.layer_shapes(), model.layers)
    h3 = list(model.hidden) + [0] * (3 - len(model.hidden))
    d3 = list(model.heads) + [0] * (3 - len(model.heads))
    head = struct.pack(
        "<17I", MAGIC, VERSION, model.role, model.feature_version, model.obs_dim,
        len(model.hidden), *h3, len(model.heads), *d3, 0, 0, 0, 0)
    parts = [head]
    for W, b in layers:
        parts.append(W.astype("<f4").tobytes())
        parts.append(b.astype("<f4").tobytes())
    out = b"".join(parts)
    if len(out) > MAX_BYTES:
        raise UdnnError("模型 %d 字节超过上限 %d" % (len(out), MAX_BYTES))
    return out


def write_udnn(path_or_bytes, role, feature_version, obs_dim, hidden, heads, weights):
    """写出 UDNN1，始终返回字节。

    path_or_bytes 为 None 或类型 bytes（占位）时只返回字节；为路径时同时写文件。
    weights：按 先各隐藏层、后各输出头 的顺序给出 (W[out,in], b[out])。
    """
    model = make_model(role, feature_version, obs_dim, hidden, heads, weights)
    data = pack_udnn(model)
    if path_or_bytes is None or path_or_bytes in (bytes, bytearray):
        return data
    with open(path_or_bytes, "wb") as f:
        f.write(data)
    return data


def read_udnn(data: Union[bytes, bytearray, memoryview, str]) -> Model:
    """从字节（或路径）解析并严格校验。"""
    if isinstance(data, str) or hasattr(data, "__fspath__"):
        with open(data, "rb") as f:
            data = f.read()
    data = bytes(data)
    if len(data) < HEADER_BYTES:
        raise UdnnError("长度不足头部")
    if len(data) > MAX_BYTES:
        raise UdnnError("超过最大字节数")
    h = struct.unpack_from("<17I", data, 0)
    magic, version, role, fver, obs_dim, n_hidden = h[0:6]
    hid3 = h[6:9]
    n_heads = h[9]
    hd3 = h[10:13]
    reserved = h[13:17]
    if magic != MAGIC:
        raise UdnnError("magic 错误: 0x%08X" % magic)
    if version != VERSION:
        raise UdnnError("version 错误: %d" % version)
    if role not in (0, 1):
        raise UdnnError("role 错误: %d" % role)
    if not (1 <= n_hidden <= 3):
        raise UdnnError("n_hidden 越界: %d" % n_hidden)
    if not (1 <= n_heads <= 3):
        raise UdnnError("n_heads 越界: %d" % n_heads)
    if any(reserved):
        raise UdnnError("reserved 必须全为 0")
    if any(hid3[n_hidden:]) or any(hd3[n_heads:]):
        raise UdnnError("未使用的 hidden/head_dim 槽必须为 0")
    hidden, heads = list(hid3[:n_hidden]), list(hd3[:n_heads])
    if obs_dim < 1 or any(x < 1 for x in hidden) or any(x < 1 for x in heads):
        raise UdnnError("维度必须为正")
    model = Model(role, fver, obs_dim, hidden, heads)
    expect = HEADER_BYTES + sum((o * i + o) * 4 for o, i in model.layer_shapes())
    if len(data) != expect:
        raise UdnnError("总长度不符: 期望 %d，实际 %d" % (expect, len(data)))
    off = HEADER_BYTES
    for o, i in model.layer_shapes():
        W = np.frombuffer(data, dtype="<f4", count=o * i, offset=off).reshape(o, i).astype(np.float32)
        off += o * i * 4
        b = np.frombuffer(data, dtype="<f4", count=o, offset=off).astype(np.float32)
        off += o * 4
        if not (np.isfinite(W).all() and np.isfinite(b).all()):
            raise UdnnError("模型含 NaN/Inf 权重")
        model.layers.append((W, b))
    return model


def _affine(x: np.ndarray, W: np.ndarray, b: np.ndarray, order: str) -> np.ndarray:
    """x[N,in] -> [N,out]。order='blas'：矩阵乘（快，求和顺序不定）；
    order='seq'：acc=b 后按输入下标 0..in-1 逐项 float32 累加（每步单独舍入、无 FMA），
    可与 C 中 `s=b[o]; for i: s+=W[o*in+i]*x[i];`（-ffp-contract=off）逐位对齐。"""
    if order == "blas":
        return (x @ W.T + b).astype(np.float32)
    if order != "seq":
        raise UdnnError("order 必须为 'blas' 或 'seq'")
    acc = np.broadcast_to(b, (x.shape[0], W.shape[0])).astype(np.float32)
    for i in range(W.shape[1]):
        acc = (acc + x[:, i:i + 1] * W[:, i][None, :]).astype(np.float32)
    return acc


def forward(model: Model, obs, order: str = "blas") -> List[np.ndarray]:
    """float32 参考前向。obs 形状 (obs_dim,) 或 (N,obs_dim)；返回各头 logits 列表（批形状与 obs 一致）。
    order 见 _affine；契约要求 C 与本函数逐元素误差 < 1e-5，order='seq' 误差通常为 0。"""
    x = np.asarray(obs, dtype=np.float32)
    single = x.ndim == 1
    if single:
        x = x[None, :]
    if x.ndim != 2 or x.shape[1] != model.obs_dim:
        raise UdnnError("obs 形状应为 (*, %d)，实际 %s" % (model.obs_dim, x.shape))
    nh = len(model.hidden)
    for W, b in model.layers[:nh]:
        x = np.maximum(_affine(x, W, b, order), np.float32(0.0)).astype(np.float32)
    outs = []
    for W, b in model.layers[nh:]:
        y = _affine(x, W, b, order)
        outs.append(y[0] if single else y)
    return outs


def argmax_first(logits) -> np.ndarray:
    """沿最后一维 argmax，并列取最小下标（numpy 默认行为，显式封装便于与 C 对齐）。"""
    return np.argmax(np.asarray(logits), axis=-1)


def random_model(role, obs_dim, hidden, heads, seed, feature_version=1) -> Model:
    """He 初始化的随机模型，供测试。"""
    m = Model(int(role), int(feature_version), int(obs_dim),
              [int(x) for x in hidden], [int(x) for x in heads])
    _check_header(m.role, m.obs_dim, m.hidden, m.heads)
    rng = np.random.RandomState(int(seed) & 0xFFFFFFFF)
    for o, i in m.layer_shapes():
        W = (rng.randn(o, i) * np.sqrt(2.0 / i)).astype(np.float32)
        b = (rng.randn(o) * 0.1).astype(np.float32)
        m.layers.append((W, b))
    return m


def make_test_vectors(model: Model, n: int, seed: int, order: str = "seq"):
    """返回 (obs[n,obs_dim], logits[n,total])；obs 取 U[-1,1]，前三行为全 0、全 1、全 -1 边界。"""
    rng = np.random.RandomState(int(seed) & 0xFFFFFFFF)
    obs = rng.uniform(-1.0, 1.0, size=(n, model.obs_dim)).astype(np.float32)
    for row, val in enumerate((0.0, 1.0, -1.0)):
        if n > row:
            obs[row] = val
    logits = np.concatenate(forward(model, obs, order), axis=1).astype(np.float32)
    return obs, logits


def pack_vectors(obs: np.ndarray, logits: np.ndarray) -> bytes:
    n, od = obs.shape
    tl = logits.shape[1]
    head = struct.pack("<5I", VEC_MAGIC, VEC_VERSION, n, od, tl)
    return head + obs.astype("<f4").tobytes() + logits.astype("<f4").tobytes()


def read_vectors(data: bytes):
    magic, ver, n, od, tl = struct.unpack_from("<5I", data, 0)
    if magic != VEC_MAGIC or ver != VEC_VERSION:
        raise UdnnError("测试向量头错误")
    if len(data) != VEC_HEADER_BYTES + 4 * n * (od + tl):
        raise UdnnError("测试向量长度不符")
    obs = np.frombuffer(data, "<f4", n * od, VEC_HEADER_BYTES).reshape(n, od).astype(np.float32)
    logits = np.frombuffer(data, "<f4", n * tl, VEC_HEADER_BYTES + 4 * n * od).reshape(n, tl).astype(np.float32)
    return obs, logits


def _parse_ints(s: str) -> List[int]:
    return [int(x) for x in s.split(",") if x.strip()]


def selftest() -> None:
    # 往返
    for role, od, hid, hds in [(0, 40, [16], [9]), (1, 64, [32, 24, 16], [9, 5, 16]), (0, 7, [3, 3], [2, 2])]:
        m = random_model(role, od, hid, hds, seed=7 + od)
        data = pack_udnn(m)
        m2 = read_udnn(data)
        assert (m2.role, m2.obs_dim, m2.hidden, m2.heads) == (role, od, hid, hds)
        assert pack_udnn(m2) == data
        o1 = forward(m, np.zeros(od, np.float32))
        o2 = forward(m2, np.zeros(od, np.float32))
        assert all(np.array_equal(a, b) for a, b in zip(o1, o2))
    # write_udnn 接口 + 手算前向
    W1 = np.array([[1, -1], [2, 0.5]], np.float32)
    b1 = np.array([0.0, -1.0], np.float32)
    Wh = np.array([[1, 1], [-1, 3]], np.float32)
    bh = np.array([0.5, 0.0], np.float32)
    data = write_udnn(None, 0, 1, 2, [2], [2], [(W1, b1), (Wh, bh)])
    m = read_udnn(data)
    x = np.array([1.0, 2.0], np.float32)
    # 隐藏: [1-2, 2+1-1]=[-1,2] -> ReLU [0,2]；头: [0+2+0.5, 0+6]=[2.5,6]
    out = forward(m, x)[0]
    assert np.allclose(out, [2.5, 6.0]), out
    assert int(argmax_first(out)) == 1
    assert int(argmax_first([1.0, 3.0, 3.0])) == 1  # 并列取最小下标
    # 严格校验
    for i, d in enumerate([data[:-1], data + b"\0", b"", struct.pack("<I", 0) + data[4:]]):
        try:
            read_udnn(d)
        except UdnnError:
            continue
        raise AssertionError("坏数据 %d 未被拒绝" % i)

    def patch(idx, val):
        a = list(struct.unpack_from("<17I", data, 0))
        a[idx] = val
        return struct.pack("<17I", *a) + data[HEADER_BYTES:]
    for idx, val in [(1, 2), (2, 2), (5, 0), (5, 4), (9, 0), (9, 4), (13, 1), (16, 1), (7, 5)]:
        try:
            read_udnn(patch(idx, val))
        except UdnnError:
            continue
        raise AssertionError("头部字段 %d=%d 未被拒绝" % (idx, val))
    # 向量往返
    m = random_model(1, 20, [8, 8], [5, 9], seed=3)
    obs, lg = make_test_vectors(m, 10, 5)
    o2, l2 = read_vectors(pack_vectors(obs, lg))
    assert np.array_equal(obs, o2) and np.array_equal(lg, l2)
    print("udnn selftest OK")


def main(argv: Sequence[str] = None) -> int:
    p = argparse.ArgumentParser(prog="python -m tools.train.udnn")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("selftest")
    g = sub.add_parser("gen-random")
    g.add_argument("--out", required=True)
    g.add_argument("--role", type=int, default=0)
    g.add_argument("--obs-dim", type=int, default=64)
    g.add_argument("--hidden", default="32,16")
    g.add_argument("--heads", default="9")
    g.add_argument("--seed", type=int, default=1)
    g.add_argument("--feature-version", type=int, default=1)
    v = sub.add_parser("gen-vectors")
    v.add_argument("--model", required=True)
    v.add_argument("--out", required=True)
    v.add_argument("--n", type=int, default=64)
    v.add_argument("--seed", type=int, default=1)
    v.add_argument("--json", action="store_true", help="改写 JSON（含 obs 与 logits）")
    a = p.parse_args(argv)
    if a.cmd == "selftest":
        selftest()
    elif a.cmd == "gen-random":
        m = random_model(a.role, a.obs_dim, _parse_ints(a.hidden), _parse_ints(a.heads),
                         a.seed, a.feature_version)
        data = pack_udnn(m)
        with open(a.out, "wb") as f:
            f.write(data)
        print("wrote %s (%d bytes)" % (a.out, len(data)))
    elif a.cmd == "gen-vectors":
        m = read_udnn(a.model)
        obs, lg = make_test_vectors(m, a.n, a.seed)
        if a.json:
            with open(a.out, "w", encoding="utf-8") as f:
                json.dump({"n": a.n, "obs_dim": m.obs_dim, "heads": m.heads,
                           "obs": obs.tolist(), "logits": lg.tolist()}, f)
        else:
            with open(a.out, "wb") as f:
                f.write(pack_vectors(obs, lg))
        print("wrote %s (n=%d)" % (a.out, a.n))
    return 0


if __name__ == "__main__":
    sys.exit(main())
