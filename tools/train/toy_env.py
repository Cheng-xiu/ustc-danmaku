"""numpy 玩具环境：多智能体躲避追踪威胁，满足 VecEnv 协议（vecenv.py）。

用途：不依赖 C 环境就能证明 PPO 实现正确、能学习。它刻意保留与真环境相同的结构特征：
  - 每个环境最多 8 个共享策略的智能体，每局开局存活数随机（3..8），死亡后槽被屏蔽（alive_mask）
  - 逐环境自动重置，被截断的局提供 final_obs/final_alive 做价值自举
  - 对手可换：脚本威胁（朝最近存活智能体追击）或 UDNN1 模型威胁（obs_dim=4、一个 9 向动作头）

规则：边长 2 的方形场地 [-1,1]^2；THREATS 个威胁；智能体每步按 9 向（8 方向 + 停）移动 0.04（对角归一化）。
威胁速度 0.028（脚本）或由模型选方向（同速）。威胁与智能体距离 < 0.10 则该智能体死亡（奖励 -1）；
存活每步 +0.01；每局最长 150 步，超时视为截断。
观测（16 维）：自身位置 2 + 3 个威胁各（相对位置 2 + 速度 2×约 17）+ 最近存活同伴的相对位置 2。
局终指标：survive（平均存活步数/最大步数）、survivors（局末存活比例）。
"""
from __future__ import annotations

from typing import Any, Dict, Optional, Tuple

import numpy as np

from . import udnn

THREATS = 3
MAX_AGENTS = 8
OBS_DIM = 2 + THREATS * 4 + 2
MAX_STEPS = 150
AGENT_SPEED = 0.04
THREAT_SPEED = 0.028
HIT_RADIUS = 0.10
SURVIVE_REWARD = 0.01
DEATH_REWARD = -1.0
THREAT_OBS_DIM = 4  # 模型威胁：自身位置 2 + 到最近存活智能体的相对位置 2

_DIRS = np.zeros((9, 2), np.float32)
for _k in range(8):
    _DIRS[_k] = (np.cos(_k * np.pi / 4), np.sin(_k * np.pi / 4))
_DIRS[8] = 0.0


class ToyDodgeVecEnv:
    role = "student"
    head_dims = (9,)
    max_agents = MAX_AGENTS
    obs_dim = OBS_DIM
    metric_names = ("survive", "survivors")
    supports_env_mask = True
    feature_version = 1

    def __init__(self, num_envs: int, seed: int = 0, **_unused):
        self.num_envs = int(num_envs)
        N, A, K = self.num_envs, MAX_AGENTS, THREATS
        self._rng = np.random.RandomState(seed & 0xFFFFFFFF)
        self.apos = np.zeros((N, A, 2), np.float32)
        self.alive = np.zeros((N, A), bool)
        self.tpos = np.zeros((N, K, 2), np.float32)
        self.tvel = np.zeros((N, K, 2), np.float32)
        self.t = np.zeros(N, np.int32)
        self.life = np.zeros((N, A), np.int32)  # 每个槽的存活步数
        self.n0 = np.zeros(N, np.int32)
        self._opp_models = [None] * N  # 逐环境的威胁模型（udnn.Model 或 None）
        self._opp_cache: Dict[int, Any] = {}

    # ---- 对手 ----
    def set_opponent(self, model: Optional[bytes], env_mask: Optional[np.ndarray] = None) -> None:
        m = None
        if model is not None:
            m = udnn.read_udnn(model)
            if m.obs_dim != THREAT_OBS_DIM or m.heads != [9]:
                raise ValueError("玩具威胁模型需 obs_dim=%d、单头 9 维" % THREAT_OBS_DIM)
        idx = range(self.num_envs) if env_mask is None else np.nonzero(np.asarray(env_mask))[0]
        for i in idx:
            self._opp_models[int(i)] = m

    def close(self) -> None:
        pass

    # ---- 重置 ----
    def _reset_envs(self, idx: np.ndarray) -> None:
        r, n = self._rng, len(idx)
        if n == 0:
            return
        self.apos[idx] = r.uniform(-0.9, 0.9, size=(n, MAX_AGENTS, 2)).astype(np.float32)
        count = r.randint(3, MAX_AGENTS + 1, size=n)
        self.alive[idx] = np.arange(MAX_AGENTS)[None, :] < count[:, None]
        self.tpos[idx] = r.uniform(-1.0, 1.0, size=(n, THREATS, 2)).astype(np.float32)
        self.tvel[idx] = 0.0
        self.t[idx] = 0
        self.life[idx] = 0
        self.n0[idx] = count

    def reset(self, seed: int) -> np.ndarray:
        self._rng = np.random.RandomState(seed & 0xFFFFFFFF)
        self._reset_envs(np.arange(self.num_envs))
        return self._obs()

    # ---- 观测 ----
    def _obs(self) -> np.ndarray:
        N, A, K = self.num_envs, MAX_AGENTS, THREATS
        obs = np.zeros((N, A, OBS_DIM), np.float32)
        obs[:, :, 0:2] = self.apos
        rel = self.tpos[:, None, :, :] - self.apos[:, :, None, :]            # [N,A,K,2]
        obs[:, :, 2:2 + 2 * K] = rel.reshape(N, A, 2 * K)
        obs[:, :, 2 + 2 * K:2 + 4 * K] = np.broadcast_to(
            (self.tvel / THREAT_SPEED).reshape(N, 1, 2 * K), (N, A, 2 * K))
        # 最近存活同伴
        d = self.apos[:, :, None, :] - self.apos[:, None, :, :]               # [N,A,A,2]
        dist = np.linalg.norm(d, axis=-1)
        dist[~self.alive[:, None, :].repeat(A, 1)] = 1e9
        dist[:, np.arange(A), np.arange(A)] = 1e9
        j = dist.argmin(axis=-1)                                              # [N,A]
        nearest = np.take_along_axis(self.apos, j[..., None], axis=1)         # [N,A,2]
        has = (dist.min(axis=-1) < 1e8)[..., None]
        obs[:, :, 2 + 4 * K:] = np.where(has, nearest - self.apos, 0.0)
        obs[~self.alive] = 0.0
        return obs

    def alive_mask(self) -> np.ndarray:
        return self.alive.copy()

    def action_mask(self):
        return None

    # ---- 威胁动力学 ----
    def _threat_dirs(self) -> np.ndarray:
        """返回威胁速度 [N,K,2]。"""
        N, K = self.num_envs, THREATS
        a = self.apos[:, None, :, :] - self.tpos[:, :, None, :]               # [N,K,A,2]
        dist = np.linalg.norm(a, axis=-1)
        dist[~self.alive[:, None, :].repeat(K, 1)] = 1e9
        j = dist.argmin(axis=-1)                                              # [N,K]
        rel = np.take_along_axis(a, j[..., None, None].repeat(2, -1), axis=2)[:, :, 0, :]
        norm = np.linalg.norm(rel, axis=-1, keepdims=True)
        vel = np.where(norm > 1e-6, rel / np.maximum(norm, 1e-6), 0.0) * THREAT_SPEED
        # 逐环境有模型的威胁改用模型选方向
        for i in range(N):
            m = self._opp_models[i]
            if m is None:
                continue
            o = np.concatenate([self.tpos[i], rel[i]], axis=1).astype(np.float32)   # [K,4]
            act = udnn.argmax_first(udnn.forward(m, o)[0])
            vel[i] = _DIRS[act] * THREAT_SPEED
        return vel.astype(np.float32)

    # ---- 步进 ----
    def step(self, actions: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray, Dict[str, Any]]:
        N, A = self.num_envs, MAX_AGENTS
        act = np.clip(np.asarray(actions)[:, :, 0].astype(np.int64), 0, 8)
        was_alive = self.alive.copy()
        self.apos = np.clip(self.apos + _DIRS[act] * AGENT_SPEED * was_alive[..., None], -1.0, 1.0).astype(np.float32)
        self.tvel = self._threat_dirs()
        self.tpos = np.clip(self.tpos + self.tvel, -1.0, 1.0).astype(np.float32)
        dist = np.linalg.norm(self.apos[:, :, None, :] - self.tpos[:, None, :, :], axis=-1)  # [N,A,K]
        hit = (dist.min(axis=-1) < HIT_RADIUS) & was_alive
        self.alive = was_alive & ~hit
        self.life += was_alive.astype(np.int32)
        self.t += 1
        rewards = np.where(was_alive, np.where(hit, DEATH_REWARD, SURVIVE_REWARD), 0.0).astype(np.float32)
        all_dead = ~self.alive.any(axis=1)
        timeout = self.t >= MAX_STEPS
        dones = all_dead | timeout
        truncated = timeout & ~all_dead
        infos: Dict[str, Any] = {"truncated": truncated}
        if dones.any():
            idx = np.nonzero(dones)[0]
            final_obs = self._obs()
            infos["final_obs"] = final_obs
            infos["final_alive"] = self.alive.copy()
            surv = (self.life / float(MAX_STEPS)).astype(np.float32)
            n0 = np.maximum(self.n0, 1)
            survive = np.zeros(N, np.float32)
            survivors = np.zeros(N, np.float32)
            survive[idx] = (surv[idx] * (np.arange(A)[None, :] < self.n0[idx, None])).sum(1) / n0[idx]
            survivors[idx] = self.alive[idx].sum(1) / n0[idx]
            infos["metrics"] = {"survive": survive, "survivors": survivors}
            self._reset_envs(idx)
        return self._obs(), rewards, dones, infos
