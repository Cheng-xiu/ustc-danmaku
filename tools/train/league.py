"""对手池 / 联赛采样：从检查点池（UDNN1 文件）按概率给每个环境组分配对手。

池里的模型必须是**对手角色**的 UDNN1（训练学生时是 Boss 模型，反之亦然）。
概率：以 script_prob 选脚本对手；否则在池中按“新近度权重”采样，第 i 新的权重 ∝ (n-i)^recency（recency=0 为均匀）。
池为空时只能是脚本。学生/Boss 交替联赛时，编排脚本把新导出的 .udnn 放进 --league-dir 即可，
训练器每次刷新对手时会重新扫描目录。
"""
from __future__ import annotations

import glob
import hashlib
import os
from dataclasses import dataclass
from typing import List, Optional, Sequence

import numpy as np

from . import udnn

SCRIPT_TAG = "script"


@dataclass
class Opponent:
    tag: str
    data: Optional[bytes]  # None = 脚本


class OpponentPool:
    def __init__(self, expect_role: Optional[int] = None, script_prob: float = 0.3,
                 recency: float = 1.0, max_size: int = 64):
        if not 0.0 <= script_prob <= 1.0:
            raise ValueError("script_prob 须在 [0,1]")
        self.expect_role = expect_role
        self.script_prob = float(script_prob)
        self.recency = float(recency)
        self.max_size = int(max_size)
        self.entries: List[Opponent] = []  # 旧 -> 新
        self._seen = set()  # 见过的模型内容哈希（含已淘汰者），防止目录刷新时把被淘汰的旧模型当作最新重新加入

    def __len__(self) -> int:
        return len(self.entries)

    def add(self, data: bytes, tag: Optional[str] = None) -> bool:
        """加入一个 UDNN1；格式或角色不符则抛 UdnnError / ValueError。返回是否新增（同内容去重）。"""
        m = udnn.read_udnn(data)
        if self.expect_role is not None and m.role != self.expect_role:
            raise ValueError("池要求 role=%d，模型 role=%d" % (self.expect_role, m.role))
        h = hashlib.sha1(data).hexdigest()
        if h in self._seen:
            return False
        self._seen.add(h)
        self.entries.append(Opponent(tag or h[:10], bytes(data)))
        if len(self.entries) > self.max_size:
            self.entries.pop(0)
        return True

    def load_dir(self, path: str) -> int:
        """按文件名排序加载目录下的 *.udnn（文件名越靠后视为越新）。返回新增数量。"""
        added = 0
        for f in sorted(glob.glob(os.path.join(path, "*.udnn"))):
            with open(f, "rb") as fh:
                data = fh.read()
            if self.add(data, os.path.splitext(os.path.basename(f))[0]):
                added += 1
        return added

    def probabilities(self) -> np.ndarray:
        """返回 [1+len] 的概率向量：下标 0 是脚本，其余为池内旧->新。"""
        n = len(self.entries)
        if n == 0:
            return np.array([1.0])
        w = (np.arange(1, n + 1, dtype=np.float64)) ** self.recency  # 新者权重大
        w = w / w.sum() * (1.0 - self.script_prob)
        return np.concatenate([[self.script_prob], w])

    def sample(self, rng: np.random.RandomState, n: int = 1) -> List[Opponent]:
        p = self.probabilities()
        picks = rng.choice(len(p), size=n, p=p)
        return [Opponent(SCRIPT_TAG, None) if k == 0 else self.entries[k - 1] for k in picks]

    def assign(self, env, rng: np.random.RandomState, groups: int = 4) -> List[str]:
        """给 env 分配对手并返回各组 tag。env 支持逐环境对手时，把环境平分为 groups 组各自采样；
        否则整个环境共用一个对手。"""
        n_envs = int(env.num_envs)
        if not getattr(env, "supports_env_mask", False) or groups <= 1 or n_envs < 2:
            opp = self.sample(rng, 1)[0]
            env.set_opponent(opp.data)
            return [opp.tag]
        groups = min(groups, n_envs)
        picks = self.sample(rng, groups)
        bounds = np.linspace(0, n_envs, groups + 1).astype(int)
        for g, opp in enumerate(picks):
            mask = np.zeros(n_envs, bool)
            mask[bounds[g]:bounds[g + 1]] = True
            env.set_opponent(opp.data, env_mask=mask)
        return [o.tag for o in picks]
