"""共享策略网络：多离散动作头 + 价值网络；可导出 UDNN1（契约 §3.7）。

Actor：obs -> Linear -> ReLU -> Linear -> ReLU（默认 128,128）-> 每个动作头一个 Linear（logits）。
Critic 默认是独立的同结构 MLP（只用于训练，不导出）；--shared-trunk 时与 Actor 共享隐藏层。
不做观测归一化（特征已在 C 中归一化）。
"""
from __future__ import annotations

from typing import List, Optional, Sequence, Tuple

import numpy as np
import torch
import torch.nn as nn

from . import udnn

MASK_FILL = -1e9


def _init_linear(layer: nn.Linear, gain: float) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain)
    nn.init.zeros_(layer.bias)
    return layer


def _mlp(sizes: Sequence[int]) -> nn.Sequential:
    layers: List[nn.Module] = []
    for i in range(len(sizes) - 1):
        layers.append(_init_linear(nn.Linear(sizes[i], sizes[i + 1]), float(np.sqrt(2.0))))
        layers.append(nn.ReLU())
    return nn.Sequential(*layers)


class ActorCritic(nn.Module):
    def __init__(self, obs_dim: int, head_dims: Sequence[int], hidden: Sequence[int] = (128, 128),
                 shared_trunk: bool = False):
        super().__init__()
        self.obs_dim = int(obs_dim)
        self.head_dims = tuple(int(d) for d in head_dims)
        self.hidden = tuple(int(h) for h in hidden)
        self.shared_trunk = bool(shared_trunk)
        sizes = [self.obs_dim, *self.hidden]
        self.actor_trunk = _mlp(sizes)
        self.heads = nn.ModuleList(
            [_init_linear(nn.Linear(self.hidden[-1], d), 0.01) for d in self.head_dims])
        if self.shared_trunk:
            self.critic_trunk = self.actor_trunk
        else:
            self.critic_trunk = _mlp(sizes)
        self.value_head = _init_linear(nn.Linear(self.hidden[-1], 1), 1.0)

    # ---- 前向 ----
    def logits(self, obs: torch.Tensor, mask: Optional[torch.Tensor] = None) -> List[torch.Tensor]:
        """各头 logits；mask 为 bool [..., L]（True=可选），屏蔽处填 -1e9。"""
        z = self.actor_trunk(obs)
        outs = [h(z) for h in self.heads]
        if mask is not None:
            off = 0
            for i, d in enumerate(self.head_dims):
                outs[i] = outs[i].masked_fill(~mask[..., off:off + d], MASK_FILL)
                off += d
        return outs

    def value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.value_head(self.critic_trunk(obs)).squeeze(-1)

    @torch.no_grad()
    def act(self, obs: torch.Tensor, mask: Optional[torch.Tensor] = None, deterministic: bool = False,
            generator: Optional[torch.Generator] = None):
        """返回 (actions int64 [..., H], logp [...], value [...])。"""
        outs = self.logits(obs, mask)
        acts, logp = [], torch.zeros(obs.shape[:-1], dtype=torch.float32, device=obs.device)
        for lg in outs:
            lp = torch.log_softmax(lg, dim=-1)
            if deterministic:
                a = lg.argmax(dim=-1)  # 并列取最小下标，与 C 推理一致
            else:
                flat = torch.multinomial(lp.reshape(-1, lp.shape[-1]).exp(), 1, generator=generator)
                a = flat.reshape(lp.shape[:-1])
            logp = logp + lp.gather(-1, a.unsqueeze(-1)).squeeze(-1)
            acts.append(a)
        return torch.stack(acts, dim=-1), logp, self.value(obs)

    def evaluate(self, obs: torch.Tensor, actions: torch.Tensor, mask: Optional[torch.Tensor] = None):
        """返回 (logp, entropy, value)；logp/entropy 为各头之和。"""
        outs = self.logits(obs, mask)
        logp = torch.zeros(obs.shape[:-1], dtype=torch.float32, device=obs.device)
        ent = torch.zeros_like(logp)
        for i, lg in enumerate(outs):
            lp = torch.log_softmax(lg, dim=-1)
            logp = logp + lp.gather(-1, actions[..., i].unsqueeze(-1)).squeeze(-1)
            ent = ent - (lp.exp() * lp).sum(-1)
        return logp, ent, self.value(obs)

    # ---- UDNN1 ----
    def actor_weights(self) -> List[Tuple[np.ndarray, np.ndarray]]:
        """先各隐藏层，后各头 的 (W[out,in], b[out]) float32。"""
        out = []
        for m in self.actor_trunk:
            if isinstance(m, nn.Linear):
                out.append((m.weight.detach().cpu().numpy().astype(np.float32),
                            m.bias.detach().cpu().numpy().astype(np.float32)))
        for h in self.heads:
            out.append((h.weight.detach().cpu().numpy().astype(np.float32),
                        h.bias.detach().cpu().numpy().astype(np.float32)))
        return out

    def to_udnn(self, role: int, feature_version: int) -> bytes:
        """导出 Actor（不含价值网络）为 UDNN1 字节。要求隐藏层数 1..3、头数 1..3。"""
        return udnn.write_udnn(None, role, feature_version, self.obs_dim, list(self.hidden),
                               list(self.head_dims), self.actor_weights())

    def load_actor_from_udnn(self, data: bytes) -> None:
        """用 UDNN1 初始化 Actor（微调用；价值网络保持随机）。形状必须一致。"""
        m = udnn.read_udnn(data)
        if m.obs_dim != self.obs_dim or tuple(m.hidden) != self.hidden or tuple(m.heads) != self.head_dims:
            raise ValueError("UDNN1 形状 (%d,%s,%s) 与当前网络 (%d,%s,%s) 不一致" % (
                m.obs_dim, m.hidden, m.heads, self.obs_dim, self.hidden, self.head_dims))
        lins = [x for x in self.actor_trunk if isinstance(x, nn.Linear)] + list(self.heads)
        with torch.no_grad():
            for lin, (W, b) in zip(lins, m.layers):
                lin.weight.copy_(torch.from_numpy(W))
                lin.bias.copy_(torch.from_numpy(b))


def export_max_error(policy: ActorCritic, data: bytes, n: int = 256, seed: int = 0) -> float:
    """导出字节经 udnn.forward（numpy）与 PyTorch 前向在随机观测上的最大绝对误差。"""
    model = udnn.read_udnn(data)
    rng = np.random.RandomState(seed)
    obs = rng.uniform(-1.0, 1.0, size=(n, policy.obs_dim)).astype(np.float32)
    ref = np.concatenate(udnn.forward(model, obs), axis=1)
    with torch.no_grad():
        dev = next(policy.parameters()).device
        got = torch.cat(policy.logits(torch.from_numpy(obs).to(dev)), dim=-1).cpu().numpy()
    return float(np.abs(ref - got).max())
