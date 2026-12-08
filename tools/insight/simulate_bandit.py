"""离线复现服务器的 Beta-Bernoulli 汤普森采样，在“已知偏好”的模拟用户上画累计遗憾曲线。

用法：
    .venv/Scripts/python.exe -m tools.insight.simulate_bandit --out runs/x/bandit.json
        [--priors runs/x/als.json] [--cluster runs/x/cluster.json] [--features runs/x/features.json]
        [--rounds 3000] [--seeds 20] [--reward continue|server]

与服务器一致的部分（参数由 common.load_server_bandit_params 从 apps/server/src 读取）：
  - 按“画像键”分组的独立多臂；臂 = 档位:混合比例；默认先验 Beta(1,1)（recommend.mjs 的 `priors[a.id] ?? [1, 1]`），
    有 banditPriors 时用它；
  - 汤普森选臂：每臂从 Beta(α,β) 采样取最大；回报 r∈[0,1] 按小数计入 α += r、β += 1−r（bandit.mjs 的 BetaBandit.update）；
  - reward=server 时回报按 synthesizeReward：弃局 0；否则 wBand×死亡时刻区间得分 + wContinue×是否 60 秒内再开。
与服务器不同的部分：随机数用 numpy（服务器是 mulberry32 + Marsaglia–Tsang），分布相同、序列不同；
  不模拟“同一玩家 30 分钟内推荐不变”。
模拟用户（已知答案，tools/insight/bots/preferences.json）：每轮随机来一名用户（8 个人格均匀），
  继续概率 p = max(pMin, pMatch − dropPerStep×|档位距离|)；reward=continue 时回报就是“是否继续”（Bernoulli(p)）。
  reward=server 时死亡时刻从 --features 里该人格×档位的机器人对局局长（未弃局的局，秒）经验分布抽取。
  画像键：给了 --cluster 时，每名用户按聚类混淆矩阵的行比例随机映射到一个簇名（模拟线上画像判错）；否则用真实人格。
遗憾 = 该用户真实人格下最佳臂的期望回报 − 所选臂的期望回报，按轮累计；多种子取均值与 2.5%–97.5% 分位区间。
对照：随机推荐、ε-greedy（ε=0.1，按画像键分组的样本均值）、平坦先验 TS、ALS 先验 TS；
参考线“每个画像键固定选其期望最优臂”（画像判错造成的遗憾下限斜率）。
"""
from __future__ import annotations

import argparse
import os
import sys

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.insight.common import (DEFAULT_PREFS, band_score, load_server_bandit_params, read_json,  # noqa: E402
                                  utf8_stdout, write_json)

DEFAULT_ARMS = ["t0:0", "t1:250", "t2:500", "t3:750", "t4:1000"]


def true_continue_prob(prefs: dict, persona: str, tier: str) -> float:
    m = prefs["continueModel"]
    d = abs(prefs["tiers"].index(prefs["personas"][persona]["prefTier"]) - prefs["tiers"].index(tier))
    return max(m["pMin"], m["pMatch"] - m["dropPerStep"] * d)


def true_abandon_prob(prefs: dict, persona: str, tier: str) -> float:
    d = abs(prefs["tiers"].index(prefs["personas"][persona]["prefTier"]) - prefs["tiers"].index(tier))
    return min(1.0, prefs["personas"][persona]["abandon"] + (prefs["abandonModel"]["mismatchBonus"] if d >= 2 else 0.0))


class Environment:
    """已知偏好的模拟用户。expected[persona][arm] 为期望回报；sample() 抽一次实际回报。"""

    def __init__(self, prefs: dict, arms: list[str], reward: str, server: dict, death_table: dict | None = None):
        self.prefs, self.arms, self.reward, self.server = prefs, arms, reward, server
        self.personas = list(prefs["personas"])
        self.death = death_table or {}
        self.expected = {}
        for p in self.personas:
            row = {}
            for a in arms:
                tier = a.split(":")[0]
                pc = true_continue_prob(prefs, p, tier)
                if reward == "continue":
                    row[a] = pc
                else:
                    pa = true_abandon_prob(prefs, p, tier)
                    deaths = self.death.get(p, {}).get(tier) or []
                    eb = float(np.mean([band_score(s, server["targetDeathSec"]) for s in deaths])) if deaths else 0.0
                    row[a] = (1 - pa) * (server["wBand"] * eb + server["wContinue"] * pc)
            self.expected[p] = row
        self.best = {p: max(self.expected[p].values()) for p in self.personas}

    def sample(self, rng: np.random.Generator, persona: str, arm: str) -> float:
        tier = arm.split(":")[0]
        cont = rng.random() < true_continue_prob(self.prefs, persona, tier)
        if self.reward == "continue":
            return 1.0 if cont else 0.0
        if rng.random() < true_abandon_prob(self.prefs, persona, tier):
            return 0.0
        deaths = self.death.get(persona, {}).get(tier) or []
        death = float(deaths[rng.integers(len(deaths))]) if deaths else None
        return self.server["wBand"] * band_score(death, self.server["targetDeathSec"]) + self.server["wContinue"] * (1.0 if cont else 0.0)


# ------------------------------------------------------------ 策略（按画像键分组）
class ThompsonPolicy:
    def __init__(self, arms, prior=(1.0, 1.0), priors_by_key: dict | None = None):
        self.arms, self.prior, self.pk = arms, prior, priors_by_key or {}
        self.state: dict[str, tuple[np.ndarray, np.ndarray]] = {}

    def _st(self, key):
        if key not in self.state:
            pri = self.pk.get(key, {})
            a = np.array([pri.get(arm, self.prior)[0] for arm in self.arms], dtype=float)
            b = np.array([pri.get(arm, self.prior)[1] for arm in self.arms], dtype=float)
            self.state[key] = (a, b)
        return self.state[key]

    def select(self, rng, key):
        a, b = self._st(key)
        return int(np.argmax(rng.beta(a, b)))  # 并列概率为 0（连续分布）；服务器并列取下标最小

    def update(self, key, i, r):
        a, b = self._st(key)
        r = min(1.0, max(0.0, r))
        a[i] += r
        b[i] += 1.0 - r


class EpsilonGreedy:
    def __init__(self, arms, eps=0.1):
        self.arms, self.eps = arms, eps
        self.n: dict[str, np.ndarray] = {}
        self.s: dict[str, np.ndarray] = {}

    def select(self, rng, key):
        n = self.n.setdefault(key, np.zeros(len(self.arms)))
        s = self.s.setdefault(key, np.zeros(len(self.arms)))
        untried = np.flatnonzero(n == 0)
        if len(untried):  # 每个臂先各试一次
            return int(rng.choice(untried))
        if rng.random() < self.eps:
            return int(rng.integers(len(self.arms)))
        return int(np.argmax(s / n))

    def update(self, key, i, r):
        self.n[key][i] += 1
        self.s[key][i] += r


class RandomPolicy:
    def __init__(self, arms):
        self.arms = arms

    def select(self, rng, key):
        return int(rng.integers(len(self.arms)))

    def update(self, key, i, r):
        pass


class FixedBestPerKey:
    """参考线：每个画像键固定选“该键下真实人格混合”的期望最优臂（知道答案，但受画像判错限制）。"""

    def __init__(self, arms, env: Environment, key_mix: dict):
        self.choice = {}
        for key, mix in key_mix.items():
            vals = [sum(w * env.expected[p][a] for p, w in mix.items()) for a in arms]
            self.choice[key] = int(np.argmax(vals))

    def select(self, rng, key):
        return self.choice[key]

    def update(self, key, i, r):
        pass


# ------------------------------------------------------------ 仿真
def key_distribution(cluster_doc: dict | None, personas: list[str]) -> dict[str, dict[str, float]]:
    """真实人格 → {画像键: 概率}。来自机器人聚类的混淆矩阵行比例；没有时为恒等映射。"""
    if not cluster_doc or not (cluster_doc.get("bot") or {}).get("validation"):
        return {p: {p: 1.0} for p in personas}
    m = cluster_doc["bot"]
    v = m["validation"]
    names = m["personaNames"]
    out = {}
    for p in personas:
        if p not in v["personaOrder"]:
            out[p] = {p: 1.0}
            continue
        row = np.array(v["confusion"][v["personaOrder"].index(p)], dtype=float)
        out[p] = {names[c]: float(row[c] / row.sum()) for c in range(len(row)) if row[c] > 0}
    return out


def simulate(env: Environment, policy_factory, rounds: int, seed: int, key_dist: dict) -> np.ndarray:
    """返回逐轮累计遗憾 [rounds]。每个种子的用户序列与画像判错对所有策略相同（同一种子派生）。"""
    rng_users = np.random.default_rng(seed)
    rng_pol = np.random.default_rng(seed + 1_000_003)
    rng_rew = np.random.default_rng(seed + 2_000_029)
    policy = policy_factory()
    personas = env.personas
    regret = np.empty(rounds)
    total = 0.0
    for t in range(rounds):
        p = personas[rng_users.integers(len(personas))]
        kd = key_dist[p]
        keys = list(kd)
        key = keys[rng_users.choice(len(keys), p=np.array([kd[k] for k in keys]))]
        i = policy.select(rng_pol, key)
        arm = env.arms[i]
        r = env.sample(rng_rew, p, arm)
        policy.update(key, i, r)
        total += env.best[p] - env.expected[p][arm]
        regret[t] = total
    return regret


def death_table_from_features(features_doc: dict) -> dict:
    """机器人对局的局长（秒）按人格 × 档位分组，仅用于 reward=server。
    取 Boss 死亡的局，以及到达最大 tick 被截断的局（导出里也是 abandon，按“局长 = 最大 tick”近似，属右删失）；
    中途弃局（局长短于最大 tick 的 abandon）不计——弃局在仿真里单独按弃局概率给 0 回报。"""
    rows = [r for r in features_doc.get("bot", []) if r.get("persona") and r.get("tier") and r.get("ticks")]
    if not rows:
        return {}
    max_t = max(r["ticks"] for r in rows)
    out: dict = {}
    for r in rows:
        if r["outcome"] == "dead" or r["ticks"] >= max_t:
            out.setdefault(r["persona"], {}).setdefault(r["tier"], []).append(r["ticks"] / 60.0)
    return out


def run_all(env, arms, rounds, seeds, key_dist, priors_by_key, server_prior) -> dict:
    personas = env.personas
    key_mix: dict[str, dict[str, float]] = {}
    for p in personas:
        for k, w in key_dist[p].items():
            key_mix.setdefault(k, {})
            key_mix[k][p] = key_mix[k].get(p, 0.0) + w / len(personas)
    policies = {
        "random": lambda: RandomPolicy(arms),
        "epsilon_greedy_0.1": lambda: EpsilonGreedy(arms, 0.1),
        "thompson_flat": lambda: ThompsonPolicy(arms, tuple(server_prior)),
        "fixed_best_per_key": lambda: FixedBestPerKey(arms, env, key_mix),
    }
    if priors_by_key:
        policies["thompson_als_prior"] = lambda: ThompsonPolicy(arms, tuple(server_prior), priors_by_key)
    curves = {}
    for name, fac in policies.items():
        R = np.stack([simulate(env, fac, rounds, s, key_dist) for s in range(seeds)])
        curves[name] = R
    return curves


def summarize_curves(curves: dict, rounds: int, points: int = 60) -> dict:
    idx = np.unique(np.linspace(0, rounds - 1, points).astype(int))
    out = {"rounds": idx.tolist(), "policies": {}}
    for name, R in curves.items():
        final = R[:, -1]
        last = R[:, -1] - R[:, max(0, rounds - 1 - rounds // 5)]
        out["policies"][name] = {
            "mean": R.mean(0)[idx].round(3).tolist(),
            "lo": np.percentile(R, 2.5, axis=0)[idx].round(3).tolist(),
            "hi": np.percentile(R, 97.5, axis=0)[idx].round(3).tolist(),
            "finalMean": float(final.mean()), "finalLo": float(np.percentile(final, 2.5)), "finalHi": float(np.percentile(final, 97.5)),
            "lastFifthSlopeMean": float(last.mean() / max(1, rounds // 5)),
        }
    return out


def main(argv=None) -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(description="汤普森采样离线遗憾仿真（模拟用户偏好为已知答案）")
    ap.add_argument("--out", required=True)
    ap.add_argument("--prefs", default=DEFAULT_PREFS)
    ap.add_argument("--priors", default=None, help="als.json（含 banditPriors）")
    ap.add_argument("--cluster", default=None, help="cluster.json（用机器人混淆矩阵模拟画像判错）")
    ap.add_argument("--features", default=None, help="features.json（reward=server 时的局长经验分布）")
    ap.add_argument("--arms", default=",".join(DEFAULT_ARMS))
    ap.add_argument("--rounds", type=int, default=3000)
    ap.add_argument("--seeds", type=int, default=20)
    ap.add_argument("--reward", choices=["continue", "server"], default="continue")
    a = ap.parse_args(argv)
    prefs = read_json(a.prefs)
    server = load_server_bandit_params()
    arms = [s.strip() for s in a.arms.split(",") if s.strip()]
    death = death_table_from_features(read_json(a.features)) if (a.features and a.reward == "server") else None
    if a.reward == "server" and not death:
        raise SystemExit("reward=server 需要 --features（机器人局长分布）")
    env = Environment(prefs, arms, a.reward, server, death)
    cluster_doc = read_json(a.cluster) if a.cluster else None
    kd = key_distribution(cluster_doc, env.personas)
    priors = read_json(a.priors)["banditPriors"] if a.priors else None
    if priors and not cluster_doc:
        print("警告：给了先验但没给 --cluster，画像键为真实人格名，先验里的画像名对不上时退回平坦先验")
    curves = run_all(env, arms, a.rounds, a.seeds, kd, priors, server["prior"])
    summ = summarize_curves(curves, a.rounds)
    doc = {
        "label": "模拟用户（已知偏好，参数取自 preferences.json）；不是真人数据",
        "reward": a.reward, "rounds": a.rounds, "seeds": a.seeds, "arms": arms,
        "serverParams": server, "expectedReward": env.expected, "bestArm": {p: max(env.expected[p], key=env.expected[p].get) for p in env.personas},
        "keyDistribution": kd, "priorsUsed": bool(priors), **summ,
    }
    write_json(a.out, doc)
    print(f"reward={a.reward}，{a.rounds} 轮 × {a.seeds} 种子；服务器参数来源 {server['source']}")
    for name, s in summ["policies"].items():
        print(f"  {name:22s} 累计遗憾 {s['finalMean']:8.1f}  [{s['finalLo']:.1f}, {s['finalHi']:.1f}]  末 1/5 斜率 {s['lastFifthSlopeMean']:.4f}/轮")
    print(f"→ {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
