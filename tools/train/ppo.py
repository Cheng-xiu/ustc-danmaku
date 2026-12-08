"""PyTorch PPO：共享策略多智能体、多离散动作头、GAE、联赛对手、CSV 日志、检查点、UDNN1 导出。

命令行：
  python -m tools.train.ppo --env toy --total-steps 400000 --seed 1
  python -m tools.train.ppo --env danmaku --role student --num-envs 256 --league-dir runs/boss_pool ...

环境选择：--env toy | danmaku | 模块:工厂函数。工厂签名
  make_env(role: str, num_envs: int, seed: int, **env_args) -> VecEnv   （danmaku 来自 tools.train.danmaku_vec）
--env-arg key=value 可重复，值按 JSON 解析（失败则当字符串）。

产物（均在 --out-dir，默认 tools/train/runs/<run-name>/）：
  args.json、log.csv（每次更新一行）、ckpt/ckpt_XXXXX.pt 与 last.pt、models/<role>_XXXXX.udnn 与 <role>_last.udnn、summary.json
"""
from __future__ import annotations

import argparse
import csv
import importlib
import json
import os
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

import numpy as np
import torch

from . import udnn
from .league import OpponentPool
from .policy import ActorCritic, export_max_error
from .vecenv import ROLE_BOSS, ROLE_STUDENT

RUNS_ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runs")
ROLE_ID = {ROLE_STUDENT: 0, ROLE_BOSS: 1}
EVAL_SEED_BASE = 1_000_000_007  # 评估种子与训练种子分开：评估环境固定用此基数


# ---------------------------------------------------------------- 环境工厂
def parse_env_args(items: List[str]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for it in items or []:
        if "=" not in it:
            raise SystemExit("--env-arg 需形如 key=value: %r" % it)
        k, v = it.split("=", 1)
        try:
            out[k] = json.loads(v)
        except ValueError:
            out[k] = v
    return out


def make_env(name: str, role: str, num_envs: int, seed: int, env_args: Dict[str, Any]):
    if name == "toy":
        from .toy_env import ToyDodgeVecEnv
        if role != ROLE_STUDENT:
            raise SystemExit("toy 环境只有 student 角色")
        return ToyDodgeVecEnv(num_envs, seed=seed, **env_args)
    if name == "danmaku":
        try:
            mod = importlib.import_module("tools.train.danmaku_vec")
        except ImportError as e:
            raise SystemExit("找不到 tools.train.danmaku_vec（任务 E 的适配器）：%s" % e)
        return mod.make_env(role=role, num_envs=num_envs, seed=seed, **env_args)
    if ":" in name:
        mod_name, fn = name.split(":", 1)
        return getattr(importlib.import_module(mod_name), fn)(role=role, num_envs=num_envs, seed=seed, **env_args)
    raise SystemExit("未知 --env: %s" % name)


# ---------------------------------------------------------------- 局统计
class EpisodeTracker:
    """从 step 结果里提取完整局的回报/长度/指标。

    回报默认定义为 sum(各槽奖励)/开局存活数（即“每个智能体的平均回报”）；环境给 infos["episode_return"] 时用环境的。"""

    def __init__(self, num_envs: int):
        self.ret = np.zeros(num_envs, np.float64)
        self.len = np.zeros(num_envs, np.int64)
        self.n0 = np.ones(num_envs, np.int64)

    def reset(self, alive: np.ndarray) -> None:
        self.ret[:] = 0
        self.len[:] = 0
        self.n0 = np.maximum(alive.sum(1), 1)

    def step(self, rewards, dones, infos, new_alive) -> List[Dict[str, float]]:
        self.ret += rewards.sum(1)
        self.len += 1
        episodes = []
        for i in np.nonzero(dones)[0]:
            r = float(infos["episode_return"][i]) if "episode_return" in infos else float(self.ret[i] / self.n0[i])
            n = int(infos["episode_length"][i]) if "episode_length" in infos else int(self.len[i])
            ep = {"return": r, "length": float(n), "env": int(i)}
            for k, v in (infos.get("metrics") or {}).items():
                ep[k] = float(np.asarray(v)[i])
            episodes.append(ep)
            self.ret[i] = 0
            self.len[i] = 0
            self.n0[i] = max(int(new_alive[i].sum()), 1)
        return episodes


def mean_of(episodes: List[Dict[str, float]], key: str) -> float:
    vals = [e[key] for e in episodes if key in e]
    return float(np.mean(vals)) if vals else float("nan")


# ---------------------------------------------------------------- GAE
def compute_gae(rewards: torch.Tensor, values: torch.Tensor, alive: torch.Tensor, dones: torch.Tensor,
                last_values: torch.Tensor, gamma: float, lam: float):
    """rewards/values [T,N,A]；alive [T+1,N,A] bool（alive[t] 为第 t 步行动前的存活，alive[T] 为滚动结束时）；
    dones [T,N] bool；last_values [N,A]（滚动结束时各槽的 V）。返回 (advantages, returns) [T,N,A]，死亡槽为 0。

    智能体在第 t 步之后“延续”当且仅当该环境没有结束且它在 t+1 仍存活；否则不自举、不累积后续 GAE。
    时限截断的价值自举由调用方预先加进 rewards。"""
    T = rewards.shape[0]
    adv = torch.zeros_like(rewards)
    gae = torch.zeros_like(last_values)
    af = alive.to(rewards.dtype)
    for t in reversed(range(T)):
        next_v = last_values if t == T - 1 else values[t + 1]
        cont = (~dones[t]).unsqueeze(-1) & alive[t + 1]
        cont = cont.to(rewards.dtype)
        delta = rewards[t] + gamma * next_v * cont - values[t]
        gae = delta + gamma * lam * cont * gae
        adv[t] = gae * af[t]
    return adv, adv + values


# ---------------------------------------------------------------- 滚动
def obs_to_tensor(obs: np.ndarray, alive: np.ndarray, device: torch.device) -> torch.Tensor:
    """把死亡/空槽的观测清零再转张量：协议规定这些行“内容无意义”，其中的 NaN/Inf 不能污染前向、
    log-prob 采样或截断自举（NaN * 0 仍是 NaN）。"""
    clean = np.where(np.asarray(alive, bool)[..., None], obs, 0.0).astype(np.float32, copy=False)
    return torch.from_numpy(clean).to(device)


@dataclass
class RolloutState:
    obs: np.ndarray
    alive: np.ndarray
    mask: Optional[np.ndarray]
    tracker: EpisodeTracker


def start_state(env, seed: int) -> RolloutState:
    obs = env.reset(seed)
    alive = env.alive_mask()
    tr = EpisodeTracker(env.num_envs)
    tr.reset(alive)
    return RolloutState(obs, alive, env.action_mask(), tr)


def collect_rollout(env, policy: ActorCritic, st: RolloutState, horizon: int, gamma: float,
                    reward_scale: float, device: torch.device):
    N, A, D, H = env.num_envs, env.max_agents, env.obs_dim, len(env.head_dims)
    L = int(sum(env.head_dims))
    f32 = dict(dtype=torch.float32, device=device)
    b_obs = torch.zeros((horizon, N, A, D), **f32)
    b_act = torch.zeros((horizon, N, A, H), dtype=torch.int64, device=device)
    b_logp = torch.zeros((horizon, N, A), **f32)
    b_val = torch.zeros((horizon, N, A), **f32)
    b_rew = torch.zeros((horizon, N, A), **f32)
    b_alive = torch.zeros((horizon + 1, N, A), dtype=torch.bool, device=device)
    b_done = torch.zeros((horizon, N), dtype=torch.bool, device=device)
    has_mask = st.mask is not None
    b_mask = torch.zeros((horizon, N, A, L), dtype=torch.bool, device=device) if has_mask else None
    episodes: List[Dict[str, float]] = []
    for t in range(horizon):
        obs_t = obs_to_tensor(st.obs, st.alive, device)
        mask_t = torch.from_numpy(st.mask).to(device) if has_mask else None
        act, logp, val = policy.act(obs_t, mask_t)
        b_obs[t] = obs_t
        b_act[t] = act
        b_logp[t] = logp
        b_val[t] = val
        b_alive[t] = torch.from_numpy(st.alive).to(device)
        if has_mask:
            b_mask[t] = mask_t
        obs, rew, dones, infos = env.step(act.cpu().numpy().astype(np.int32))
        new_alive = env.alive_mask()
        episodes += st.tracker.step(rew, dones, infos, new_alive)
        r = torch.from_numpy(rew.astype(np.float32)).to(device) * reward_scale
        b_done[t] = torch.from_numpy(dones).to(device)
        trunc = infos.get("truncated")
        if trunc is not None and np.asarray(trunc).any():
            tr = np.asarray(trunc, bool) & dones
            if "final_obs" in infos:
                fa = infos.get("final_alive")
                fa = np.asarray(st.alive if fa is None else fa, bool)
                with torch.no_grad():
                    vf = policy.value(obs_to_tensor(infos["final_obs"], fa, device))
                sel = torch.from_numpy(fa & tr[:, None]).to(device)
                r = r + gamma * torch.where(sel, vf, torch.zeros_like(vf))
        b_rew[t] = r
        st.obs, st.alive, st.mask = obs, new_alive, env.action_mask()
    b_alive[horizon] = torch.from_numpy(st.alive).to(device)
    with torch.no_grad():
        last_v = policy.value(obs_to_tensor(st.obs, st.alive, device)) * b_alive[horizon].to(torch.float32)
    return dict(obs=b_obs, act=b_act, logp=b_logp, val=b_val, rew=b_rew, alive=b_alive, done=b_done,
                mask=b_mask, last_val=last_v), episodes


# ---------------------------------------------------------------- 更新
def ppo_update(policy: ActorCritic, opt: torch.optim.Optimizer, roll: Dict[str, Any], adv: torch.Tensor,
               ret: torch.Tensor, args, ent_coef: float, device: torch.device) -> Dict[str, float]:
    T, N, A, D = roll["obs"].shape
    valid = roll["alive"][:T].reshape(-1).nonzero(as_tuple=False).squeeze(-1)
    n = int(valid.numel())
    if n == 0:
        return dict(entropy=float("nan"), approx_kl=0.0, clipfrac=0.0, policy_loss=0.0, value_loss=0.0,
                    explained_var=float("nan"), samples=0)
    obs = roll["obs"].reshape(-1, D)[valid]
    act = roll["act"].reshape(-1, roll["act"].shape[-1])[valid]
    old_logp = roll["logp"].reshape(-1)[valid]
    old_val = roll["val"].reshape(-1)[valid]
    mask = roll["mask"].reshape(-1, roll["mask"].shape[-1])[valid] if roll["mask"] is not None else None
    adv_f = adv.reshape(-1)[valid]
    ret_f = ret.reshape(-1)[valid]
    if args.norm_adv and n > 1:
        adv_f = (adv_f - adv_f.mean()) / (adv_f.std() + 1e-8)
    mb = max(1, n // args.minibatches)
    stats = dict(entropy=0.0, approx_kl=0.0, clipfrac=0.0, policy_loss=0.0, value_loss=0.0)
    count = 0
    stop = False
    for _ in range(args.epochs):
        perm = torch.randperm(n, device=device)
        for s in range(0, n, mb):
            idx = perm[s:s + mb]
            logp, ent, val = policy.evaluate(obs[idx], act[idx], mask[idx] if mask is not None else None)
            log_ratio = logp - old_logp[idx]
            ratio = log_ratio.exp()
            pg = torch.max(-adv_f[idx] * ratio, -adv_f[idx] * ratio.clamp(1 - args.clip, 1 + args.clip)).mean()
            if args.clip_vloss:
                v_clip = old_val[idx] + (val - old_val[idx]).clamp(-args.clip, args.clip)
                vl = 0.5 * torch.max((val - ret_f[idx]) ** 2, (v_clip - ret_f[idx]) ** 2).mean()
            else:
                vl = 0.5 * ((val - ret_f[idx]) ** 2).mean()
            ent_m = ent.mean()
            loss = pg + args.vf_coef * vl - ent_coef * ent_m
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(policy.parameters(), args.max_grad_norm)
            opt.step()
            with torch.no_grad():
                kl = ((ratio - 1) - log_ratio).mean().item()
                stats["entropy"] += ent_m.item()
                stats["approx_kl"] += kl
                stats["clipfrac"] += ((ratio - 1).abs() > args.clip).float().mean().item()
                stats["policy_loss"] += pg.item()
                stats["value_loss"] += vl.item()
                count += 1
            if args.target_kl and kl > args.target_kl:
                stop = True
                break
        if stop:
            break
    stats = {k: v / max(count, 1) for k, v in stats.items()}
    var = ret_f.var().item()
    stats["explained_var"] = float("nan") if var < 1e-12 else 1.0 - (ret_f - old_val).var().item() / var
    stats["samples"] = n
    return stats


# ---------------------------------------------------------------- 评估
def evaluate_policy(env, policy: ActorCritic, device: torch.device, seed: int, episodes_per_env: int,
                    max_steps: int = 200_000) -> Dict[str, float]:
    """确定性（argmax）评估：每个环境完成 episodes_per_env 局后停止，只统计各环境前 E 局，避免短局偏置。"""
    st = start_state(env, seed)
    done_count = np.zeros(env.num_envs, np.int64)
    eps: List[Dict[str, float]] = []
    for _ in range(max_steps):
        obs_t = obs_to_tensor(st.obs, st.alive, device)
        mask_t = torch.from_numpy(st.mask).to(device) if st.mask is not None else None
        act, _, _ = policy.act(obs_t, mask_t, deterministic=True)
        obs, rew, dones, infos = env.step(act.cpu().numpy().astype(np.int32))
        new_alive = env.alive_mask()
        for e in st.tracker.step(rew, dones, infos, new_alive):
            if done_count[e["env"]] < episodes_per_env:
                eps.append(e)
            done_count[e["env"]] += 1
        st.obs, st.alive, st.mask = obs, new_alive, env.action_mask()
        if (done_count >= episodes_per_env).all():
            break
    out = {"return": mean_of(eps, "return"), "length": mean_of(eps, "length"), "episodes": float(len(eps))}
    for m in env.metric_names:
        out[m] = mean_of(eps, m)
    return out


# ---------------------------------------------------------------- 日志 / 检查点
class CsvLog:
    def __init__(self, path: str, columns: List[str], append: bool):
        self.columns = columns
        exists = append and os.path.exists(path) and os.path.getsize(path) > 0
        self.f = open(path, "a" if exists else "w", newline="", encoding="utf-8")
        self.w = csv.DictWriter(self.f, fieldnames=columns, extrasaction="ignore")
        if not exists:
            self.w.writeheader()

    def row(self, d: Dict[str, Any]) -> None:
        out = {}
        for c in self.columns:
            v = d.get(c, "")
            if isinstance(v, (float, np.floating)):
                v = "" if np.isnan(v) else "%.6g" % v
            out[c] = v
        self.w.writerow(out)
        self.f.flush()

    def close(self) -> None:
        self.f.close()


def log_columns(metric_names) -> List[str]:
    cols = ["update", "env_steps", "agent_steps", "time_s", "sps", "lr", "ent_coef", "episodes",
            "mean_return", "mean_length", "entropy", "approx_kl", "clipfrac", "policy_loss", "value_loss",
            "explained_var", "opponent"]
    cols += ["train_" + m for m in metric_names]
    cols += ["eval_return", "eval_length"] + ["eval_" + m for m in metric_names]
    return cols


def save_checkpoint(path: str, policy: ActorCritic, opt, update: int, env_steps: int, args) -> None:
    torch.save({"policy": policy.state_dict(), "opt": opt.state_dict(), "update": update,
                "env_steps": env_steps, "args": vars(args), "torch_rng": torch.get_rng_state(),
                "np_rng": np.random.get_state()}, path)


def load_init_checkpoint(policy: ActorCritic, path: str, device) -> Dict[str, Any]:
    """--init-from：从检查点（save_checkpoint 写的 .pt，或直接是 state_dict）加载 Actor 与 Critic 的权重。

    只加载 policy 的 state_dict；优化器、更新号、学习率/熵退火进度、随机数状态都不恢复（与 --resume 不同）。
    结构必须完全一致（键集合与每个张量形状），否则抛 ValueError。返回来源信息（路径、sha256、源更新号/步数）。"""
    import hashlib
    with open(path, "rb") as f:
        raw = f.read()
    ck = torch.load(path, map_location=device, weights_only=False)
    sd = ck["policy"] if isinstance(ck, dict) and "policy" in ck else ck
    if not isinstance(sd, dict):
        raise ValueError("--init-from %s：既不是检查点也不是 state_dict" % path)
    own = policy.state_dict()
    missing = sorted(set(own) - set(sd))
    extra = sorted(set(sd) - set(own))
    bad = sorted(k for k in set(own) & set(sd) if tuple(own[k].shape) != tuple(sd[k].shape))
    if missing or extra or bad:
        raise ValueError("--init-from %s 与当前网络结构不一致：缺少 %s，多出 %s，形状不同 %s" % (
            path, missing, extra, ["%s %s≠%s" % (k, tuple(sd[k].shape), tuple(own[k].shape)) for k in bad]))
    policy.load_state_dict(sd, strict=True)
    info: Dict[str, Any] = {"path": path, "sha256": hashlib.sha256(raw).hexdigest()}
    if isinstance(ck, dict) and "policy" in ck:
        info["source_update"] = ck.get("update")
        info["source_env_steps"] = ck.get("env_steps")
    return info


def export_relative_error(policy: ActorCritic, data: bytes, n: int = 256, seed: int = 0) -> float:
    """导出一致性的相对误差：同 policy.export_max_error 的随机观测（同 n、同种子），
    |numpy 前向 − PyTorch 前向| / max(1, 该样本该动作头 logits 的最大绝对值) 的最大值。

    绝对误差随 logit 量级增长：CUDA 与 numpy 的浮点求和顺序不同，阶段一模型 logits 最大约 160 时绝对差
    3e-5–6e-5；逐元素相对（÷ max(1, |该 logit|)）在相消处仍可达 1e-5–2e-5（试跑实测）。动作选择只看同一头内
    logits 的差，所以按“同一头同一行的量级”归一；真正的导出错误（布局/转置）是 O(1) 级别，不会被掩盖。
    绝对误差仍另记在 summary 里。"""
    model = udnn.read_udnn(data)
    rng = np.random.RandomState(seed)
    obs = rng.uniform(-1.0, 1.0, size=(n, policy.obs_dim)).astype(np.float32)
    refs = udnn.forward(model, obs)
    with torch.no_grad():
        dev = next(policy.parameters()).device
        gots = [g.cpu().numpy() for g in policy.logits(torch.from_numpy(obs).to(dev))]
    worst = 0.0
    for ref, got in zip(refs, gots):
        scale = np.maximum(1.0, np.abs(ref).max(axis=-1, keepdims=True))
        worst = max(worst, float((np.abs(ref - got) / scale).max()))
    return worst


EXPORT_REL_TOL = 1e-5  # 导出一致性：|Δ| <= 1e-5 × max(1, 同一头同一行 |logit| 的最大值)


def export_models(policy: ActorCritic, env, out_dir: str, tag: str, update: int):
    """导出 UDNN1（带编号与 last 两份），返回 (与 numpy 前向的最大绝对误差, 最大相对误差)。"""
    data = policy.to_udnn(ROLE_ID[env.role], env.feature_version)
    err = export_max_error(policy, data)
    rel = export_relative_error(policy, data)
    os.makedirs(os.path.join(out_dir, "models"), exist_ok=True)
    for name in ("%s_%05d.udnn" % (tag, update), "%s_last.udnn" % tag):
        with open(os.path.join(out_dir, "models", name), "wb") as f:
            f.write(data)
    return err, rel


# ---------------------------------------------------------------- 训练主流程
def train(args) -> Dict[str, Any]:
    torch.set_num_threads(args.torch_threads)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)
    device = torch.device("cuda" if args.device == "auto" and torch.cuda.is_available()
                          else ("cpu" if args.device == "auto" else args.device))
    env_args = parse_env_args(args.env_arg)
    env = make_env(args.env, args.role, args.num_envs, args.seed, env_args)
    role = env.role
    eval_env = make_env(args.env, args.role, args.eval_envs, EVAL_SEED_BASE, env_args) if args.eval_every > 0 else None
    name = args.run_name or "%s_%s_s%d" % (args.env.replace(":", "_"), role, args.seed)
    out_dir = args.out_dir or os.path.join(RUNS_ROOT, name)
    os.makedirs(os.path.join(out_dir, "ckpt"), exist_ok=True)
    os.makedirs(os.path.join(out_dir, "models"), exist_ok=True)
    with open(os.path.join(out_dir, "args.json"), "w", encoding="utf-8") as f:
        json.dump(vars(args), f, ensure_ascii=False, indent=1)

    if not 1 <= len(args.hidden) <= 3 or not 1 <= len(env.head_dims) <= 3:
        raise SystemExit("UDNN1 要求隐藏层数与动作头数都在 1..3（hidden=%s，heads=%s）" % (args.hidden, env.head_dims))
    policy = ActorCritic(env.obs_dim, env.head_dims, tuple(args.hidden), args.shared_trunk).to(device)
    opt = torch.optim.Adam(policy.parameters(), lr=args.lr, eps=1e-5)
    if args.init_udnn and getattr(args, "init_from", None):
        raise SystemExit("--init-udnn 与 --init-from 只能二选一")
    if args.init_udnn:
        with open(args.init_udnn, "rb") as f:
            policy.load_actor_from_udnn(f.read())
    start_update, env_steps = 0, 0
    last_ckpt = os.path.join(out_dir, "ckpt", "last.pt")
    resuming = bool(args.resume and os.path.exists(last_ckpt))
    init_info = None
    if getattr(args, "init_from", None) and not resuming:   # 续训时以 last.pt 为准，不再热启动
        init_info = load_init_checkpoint(policy, args.init_from, device)
        with open(os.path.join(out_dir, "init_from.json"), "w", encoding="utf-8") as f:
            json.dump(init_info, f, ensure_ascii=False, indent=1)
        print("[init-from] %s sha256=%s 源更新 %s 源步数 %s（Actor+Critic；优化器重新初始化）" % (
            init_info["path"], init_info["sha256"], init_info.get("source_update"),
            init_info.get("source_env_steps")), flush=True)
    if resuming:
        ck = torch.load(last_ckpt, map_location=device, weights_only=False)
        policy.load_state_dict(ck["policy"])
        opt.load_state_dict(ck["opt"])
        start_update, env_steps = int(ck["update"]), int(ck["env_steps"])
        torch.set_rng_state(ck["torch_rng"].cpu())
        np.random.set_state(ck["np_rng"])

    pool = None
    league_rng = np.random.RandomState(args.seed + 1)
    if args.league_dir:
        expect = 1 - ROLE_ID[role]
        pool = OpponentPool(expect_role=expect, script_prob=args.script_prob, recency=args.recency)

    steps_per_update = args.num_envs * args.horizon
    num_updates = max(1, -(-args.total_steps // steps_per_update))
    columns = log_columns(env.metric_names)
    log = CsvLog(os.path.join(out_dir, "log.csv"), columns, append=args.resume and start_update > 0)

    def do_eval():
        return evaluate_policy(eval_env, policy, device, EVAL_SEED_BASE, args.eval_episodes)

    def eval_row(update, ev):
        row = {"update": update, "env_steps": env_steps, "eval_return": ev["return"], "eval_length": ev["length"]}
        row.update({"eval_" + m: ev[m] for m in env.metric_names})
        return row

    summary: Dict[str, Any] = {"run": name, "out_dir": out_dir, "device": str(device), "num_updates": num_updates,
                               "env": args.env, "role": role}
    if init_info is not None:
        summary["init_from"] = init_info
    if eval_env is not None and start_update == 0:
        ev0 = do_eval()
        summary["eval_before"] = ev0
        log.row(eval_row(0, ev0))
        print("[eval @0] return=%.4f length=%.1f %s" % (ev0["return"], ev0["length"],
              " ".join("%s=%.3f" % (m, ev0[m]) for m in env.metric_names)), flush=True)

    st = start_state(env, args.seed)
    t0 = time.time()
    tag = role
    opp_tag = "script"
    ev = None
    for update in range(start_update + 1, num_updates + 1):
        frac = (update - 1) / max(num_updates, 1)
        lr = args.lr * (1.0 - frac * (1.0 - args.lr_final_frac)) if args.anneal_lr else args.lr
        for g in opt.param_groups:
            g["lr"] = lr
        ent_coef = args.ent_coef + (args.ent_coef_final - args.ent_coef) * frac if args.ent_coef_final is not None \
            else args.ent_coef
        if pool is not None and (update - 1) % args.opp_refresh == 0:
            pool.load_dir(args.league_dir)
            opp_tag = "+".join(pool.assign(env, league_rng, args.opp_groups))

        roll, episodes = collect_rollout(env, policy, st, args.horizon, args.gamma, args.reward_scale, device)
        adv, ret = compute_gae(roll["rew"], roll["val"], roll["alive"], roll["done"], roll["last_val"],
                               args.gamma, args.gae_lambda)
        stats = ppo_update(policy, opt, roll, adv, ret, args, ent_coef, device)
        env_steps += steps_per_update
        agent_steps = int(roll["alive"][:-1].sum().item())

        elapsed = time.time() - t0
        row = {"update": update, "env_steps": env_steps, "agent_steps": agent_steps, "time_s": elapsed,
               "sps": (update - start_update) * steps_per_update / max(elapsed, 1e-9), "lr": lr,
               "ent_coef": ent_coef, "episodes": len(episodes), "mean_return": mean_of(episodes, "return"),
               "mean_length": mean_of(episodes, "length"), "opponent": opp_tag, **{
                   k: stats[k] for k in ("entropy", "approx_kl", "clipfrac", "policy_loss", "value_loss",
                                         "explained_var")}}
        for m in env.metric_names:
            row["train_" + m] = mean_of(episodes, m)
        if eval_env is not None and (update % args.eval_every == 0 or update == num_updates):
            ev = do_eval()
            row.update(eval_row(update, ev))
        log.row(row)
        if update % args.print_every == 0 or update == num_updates:
            print("[upd %d/%d] steps=%d ret=%.4f len=%.1f ent=%.3f kl=%.4f %s sps=%.0f" % (
                update, num_updates, env_steps, row["mean_return"], row["mean_length"], stats["entropy"],
                stats["approx_kl"], ("eval=%.4f" % ev["return"]) if ev and "eval_return" in row else "",
                row["sps"]), flush=True)
        if update % args.ckpt_every == 0 or update == num_updates:
            save_checkpoint(os.path.join(out_dir, "ckpt", "ckpt_%05d.pt" % update), policy, opt, update, env_steps, args)
            save_checkpoint(last_ckpt, policy, opt, update, env_steps, args)
            err, rel = export_models(policy, env, out_dir, tag, update)
            summary["export_max_error"] = err
            summary["export_max_rel_error"] = rel
            if rel > EXPORT_REL_TOL:
                print("警告：UDNN1 导出相对误差 %.2e > %.0e（绝对误差 %.2e）" % (rel, EXPORT_REL_TOL, err), flush=True)
    log.close()
    if eval_env is not None:
        summary["eval_after"] = ev if ev is not None else do_eval()
    summary["env_steps"] = env_steps
    summary["time_s"] = time.time() - t0
    with open(os.path.join(out_dir, "summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    env.close()
    if eval_env is not None:
        eval_env.close()
    return summary


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m tools.train.ppo", description="共享策略多智能体 PPO")
    a = p.add_argument
    a("--env", default="toy", help="toy | danmaku | 模块:工厂")
    a("--role", default="student", choices=[ROLE_STUDENT, ROLE_BOSS])
    a("--env-arg", action="append", default=[], help="传给环境工厂的 key=value（JSON 值），可重复")
    a("--num-envs", type=int, default=64)
    a("--horizon", type=int, default=64, help="每次更新每个环境的滚动步数")
    a("--total-steps", type=int, default=1_000_000, help="总环境步数（num_envs*horizon 为一次更新）")
    a("--seed", type=int, default=1)
    a("--device", default="cpu", help="cpu | cuda | auto")
    a("--torch-threads", type=int, default=4)
    a("--hidden", type=int, nargs="+", default=[128, 128])
    a("--shared-trunk", action="store_true", help="价值网络与 Actor 共享隐藏层（默认独立）")
    a("--lr", type=float, default=3e-4)
    a("--lr-final-frac", type=float, default=0.1)
    a("--anneal-lr", dest="anneal_lr", action="store_true", default=True)
    a("--no-anneal-lr", dest="anneal_lr", action="store_false")
    a("--gamma", type=float, default=0.99)
    a("--gae-lambda", type=float, default=0.95)
    a("--clip", type=float, default=0.2)
    a("--clip-vloss", action="store_true")
    a("--ent-coef", type=float, default=0.01)
    a("--ent-coef-final", type=float, default=None, help="线性退火的终值（默认不退火）")
    a("--vf-coef", type=float, default=0.5)
    a("--max-grad-norm", type=float, default=0.5)
    a("--epochs", type=int, default=4)
    a("--minibatches", type=int, default=4)
    a("--target-kl", type=float, default=0.0, help=">0 时 KL 超过即提前结束本次更新")
    a("--norm-adv", dest="norm_adv", action="store_true", default=True)
    a("--no-norm-adv", dest="norm_adv", action="store_false")
    a("--reward-scale", type=float, default=1.0)
    a("--eval-every", type=int, default=10, help="每 N 次更新做一次留出种子评估；0 关闭")
    a("--eval-envs", type=int, default=32)
    a("--eval-episodes", type=int, default=4, help="每个评估环境完成的局数")
    a("--ckpt-every", type=int, default=20)
    a("--print-every", type=int, default=5)
    a("--run-name", default=None)
    a("--out-dir", default=None)
    a("--resume", action="store_true", help="从 out-dir/ckpt/last.pt 续训（环境状态不恢复，不保证逐位复现）")
    a("--init-udnn", default=None, help="用 UDNN1 初始化 Actor（微调）")
    a("--init-from", default=None,
      help="用检查点 .pt 的 policy state_dict 初始化 Actor 与 Critic（结构须一致）；优化器、更新号、"
           "学习率进度不恢复（从 --lr 重新退火）。与 --init-udnn 互斥；--resume 且 last.pt 存在时忽略")
    a("--league-dir", default=None, help="对手池目录（对手角色的 *.udnn）；不给则始终用脚本对手")
    a("--script-prob", type=float, default=0.3)
    a("--recency", type=float, default=1.0)
    a("--opp-refresh", type=int, default=5)
    a("--opp-groups", type=int, default=4)
    return p


def main(argv=None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass
    args = build_parser().parse_args(argv)
    s = train(args)
    b, e = s.get("eval_before"), s.get("eval_after")
    if b and e:
        print("评估回报 前 %.4f -> 后 %.4f；存活时间/指标：%s -> %s" % (
            b["return"], e["return"], {k: round(v, 4) for k, v in b.items()},
            {k: round(v, 4) for k, v in e.items()}))
    print("产物目录：%s" % s["out_dir"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
