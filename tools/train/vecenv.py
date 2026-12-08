"""批量环境协议 VecEnv（契约 §8；任务 E 的 C 批量环境与本目录的玩具环境都实现它）。

数组约定（N = num_envs，A = max_agents，D = obs_dim，H = len(head_dims)，L = sum(head_dims)）：

  obs          float32 [N, A, D]   已在环境一侧归一化；死亡/空槽的行内容无意义（建议全 0），训练器不会使用
  actions      int32   [N, A, H]   每个动作头一个下标；死亡槽的动作被环境忽略（可填任意值）
  rewards      float32 [N, A]      本步（一次决策）每个槽收到的奖励；步前存活的槽才有意义，死亡槽填 0
  dones        bool    [N]         该环境这一步之后本局结束（死亡/超时/截断都算）
  alive_mask() bool    [N, A]      “当前 obs 对应的决策点上，哪些槽要行动”。死亡槽与未启用槽为 False
  action_mask() bool   [N, A, L]   各头拼接后的动作可用性（True = 可选）；无任何限制时可返回 None。
                                   Boss 只有出招头（第 2 个头）有限制；其余头全 True。
                                   每个头至少要有一个 True。

时序（与 gym 的 VectorEnv 自动重置语义一致）：
  obs0 = env.reset(seed)                      # 同时决定 alive_mask()/action_mask()
  loop:
      a = policy(obs, env.alive_mask(), env.action_mask())
      obs, rewards, dones, infos = env.step(a)
  当 dones[i] 为 True 时，环境 i 已经自动重置：返回的 obs[i] / alive_mask()[i] / action_mask()[i]
  属于**新一局**的第一个决策点；被终止那一局的最后观测放在
  infos["final_obs"] float32 [N, A, D]（仅 dones 为 True 的行有意义）。

  infos 的约定键（均可选，缺省时训练器采取括号内的退路）：
    "truncated"   bool [N]          因时限被截断而非真正终止（缺省：全 False，done 一律按终止处理）
    "final_obs"   float32 [N,A,D]   同上；truncated 的环境需要它来做价值自举
    "final_alive" bool [N, A]       被截断那一刻仍存活的槽（缺省：用上一步之前的 alive_mask 近似）
    "episode_return" float32 [N]    环境自定义的整局回报（缺省：训练器累计 sum(rewards)/开局存活数）
    "episode_length" int32 [N]      整局决策步数（缺省：训练器自己数）
    "metrics" dict[str, float32 [N]] 整局评估指标，仅 dones 为 True 的行有意义；
                                    键必须是 metric_names 的子集

角色与头：
  role == "student"：max_agents = 8，head_dims = (9,)；学生共享一套策略，每个存活槽各自行动
  role == "boss"   ：max_agents = 1，head_dims = (9, 5, 16)（移动 × 出招 × 瞄准），出招头带掩码

对手：被训练角色的对手由 C 内部给出（脚本，或模型槽里的 UDNN1 模型）。set_opponent 的 model 是
**对手角色**的 UDNN1 字节；None 表示脚本对手。env_mask 为 bool [N] 时只改变这些环境；
不支持逐环境对手的实现把 supports_env_mask 置 False 并在收到非 None 的 env_mask 时抛 NotImplementedError。

模块还提供 check_vecenv()：用随机策略跑几步并核对上面的形状/dtype/语义，E 的适配器与测试可直接调用。
"""
from __future__ import annotations

from typing import Any, Dict, Optional, Protocol, Sequence, Tuple, runtime_checkable

import numpy as np

ROLE_STUDENT = "student"
ROLE_BOSS = "boss"
STUDENT_HEADS = (9,)
BOSS_HEADS = (9, 5, 16)
STUDENT_MAX_AGENTS = 8
BOSS_MAX_AGENTS = 1


@runtime_checkable
class VecEnv(Protocol):
    num_envs: int
    role: str                       # "student" | "boss"
    obs_dim: int
    head_dims: Tuple[int, ...]      # 学生 (9,)；Boss (9, 5, 16)
    max_agents: int                 # 学生 8；Boss 1
    metric_names: Tuple[str, ...]   # infos["metrics"] 允许出现的键
    supports_env_mask: bool         # set_opponent 是否支持逐环境对手
    feature_version: int            # 写进 UDNN1 头部（AI_FEATURE_VERSION）

    def reset(self, seed: int) -> np.ndarray:
        """重置全部环境并返回 obs float32 [N, A, D]。同一 seed 必须得到同一条轨迹（给定相同动作序列）。"""

    def step(self, actions: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray, Dict[str, Any]]:
        """actions int32 [N, A, H] -> (obs, rewards, dones, infos)，见模块说明。"""

    def alive_mask(self) -> np.ndarray:
        """bool [N, A]：当前决策点哪些槽要行动。"""

    def action_mask(self) -> Optional[np.ndarray]:
        """bool [N, A, L] 或 None。"""

    def set_opponent(self, model: Optional[bytes], env_mask: Optional[np.ndarray] = None) -> None:
        """切换对手：model 为对手角色的 UDNN1 字节，None = 脚本。"""

    def close(self) -> None:
        ...


def total_logits(head_dims: Sequence[int]) -> int:
    return int(sum(head_dims))


def check_vecenv(env: VecEnv, seed: int = 0, steps: int = 20) -> None:
    """用随机（合法）动作跑若干步，核对协议；不符合时抛 AssertionError，信息含出错位置。"""
    N, A, D = env.num_envs, env.max_agents, env.obs_dim
    heads = tuple(env.head_dims)
    L = total_logits(heads)
    assert env.role in (ROLE_STUDENT, ROLE_BOSS), "role 非法: %r" % (env.role,)
    expect_heads = STUDENT_HEADS if env.role == ROLE_STUDENT else BOSS_HEADS
    assert heads == expect_heads or getattr(env, "allow_custom_heads", False), \
        "head_dims 应为 %s，实际 %s" % (expect_heads, heads)
    assert 1 <= A <= 8 and N >= 1 and D >= 1
    rng = np.random.RandomState(seed)

    def check_obs(obs, tag):
        assert isinstance(obs, np.ndarray) and obs.dtype == np.float32 and obs.shape == (N, A, D), \
            "%s: obs 应为 float32 %s，实际 %s %s" % (tag, (N, A, D), obs.dtype, obs.shape)
        alive = env.alive_mask()
        assert alive.dtype == np.bool_ and alive.shape == (N, A), "%s: alive_mask 形状/dtype 错" % tag
        assert np.isfinite(obs[alive]).all(), "%s: 存活槽 obs 含 NaN/Inf" % tag
        assert alive.any(axis=1).all(), "%s: 每个环境至少要有一个存活槽" % tag
        mask = env.action_mask()
        if mask is not None:
            assert mask.dtype == np.bool_ and mask.shape == (N, A, L), "%s: action_mask 形状/dtype 错" % tag
            off = 0
            for d in heads:
                ok = mask[..., off:off + d].any(axis=-1)
                assert ok[alive].all(), "%s: 存活槽存在全被屏蔽的动作头" % tag
                off += d
        return alive, mask

    def random_actions(mask):
        act = np.zeros((N, A, len(heads)), np.int32)
        off = 0
        for h, d in enumerate(heads):
            for i in range(N):
                for a in range(A):
                    allowed = np.arange(d) if mask is None else np.nonzero(mask[i, a, off:off + d])[0]
                    if len(allowed) == 0:
                        allowed = np.arange(d)
                    act[i, a, h] = rng.choice(allowed)
            off += d
        return act

    obs = env.reset(seed)
    alive, mask = check_obs(obs, "reset")
    for t in range(steps):
        a = random_actions(mask)
        obs, rew, dones, infos = env.step(a)
        assert rew.dtype == np.float32 and rew.shape == (N, A), "step %d: rewards 应为 float32 %s" % (t, (N, A))
        assert np.isfinite(rew).all(), "step %d: rewards 含 NaN/Inf" % t
        assert dones.dtype == np.bool_ and dones.shape == (N,), "step %d: dones 应为 bool [N]" % t
        assert isinstance(infos, dict)
        assert (rew[~alive] == 0).all(), "step %d: 步前死亡槽的奖励应为 0" % t
        if dones.any():
            assert "final_obs" in infos or not infos.get("truncated", np.zeros(N, bool)).any(), \
                "step %d: 有 truncated 但没有 final_obs" % t
        if "metrics" in infos:
            assert set(infos["metrics"]).issubset(set(env.metric_names)), "metrics 键不在 metric_names 内"
            for k, v in infos["metrics"].items():
                assert np.asarray(v).shape == (N,), "metrics[%s] 形状应为 (N,)" % k
        alive, mask = check_obs(obs, "step %d" % t)
