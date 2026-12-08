"""玩家 × 配方的隐式反馈 ALS（Hu–Koren–Volinsky 2008 的带置信度隐式 ALS，numpy 实现）→ 每类画像对各臂的 Beta 先验。

用法：
    .venv/Scripts/python.exe -m tools.insight.als --features runs/x/features.json --cluster runs/x/cluster.json \
        --out runs/x/als.json [--side bot|human] [--prefs tools/insight/bots/preferences.json]

矩阵定义（side 只取一边：真人或 AI 虚拟玩家，不混算）：
  行 = 玩家，列 = 配方（档位:混合比例:模式）；只用“是否继续玩”已知的局（玩家最后一局删失，不计）。
  n_ui = 该玩家在该配方上的局数，k_ui = 其中“60 秒内再开一局”的局数。
  偏好 p_ui = k_ui / n_ui（观测到的继续率，0..1）；未观测 p_ui = 0。
  置信度 c_ui = 1 + α·n_ui（未观测为 1）。
  目标：min Σ_ui c_ui (p_ui − x_u·y_i)² + λ(Σ‖x_u‖² + Σ‖y_i‖²)，交替闭式求解。
先验（banditPriors[画像名][臂] = [α, β]）：
  画像 = 玩家多数局所在的簇（cluster.json 的 labels → personaNames）；
  m = 该画像玩家的 clip(x_u·y_i, 0.02, 0.98) 平均；强度 s = s0 + min(该画像在该配方上的观测局数, smax)；
  α = m·s，β = (1−m)·s（夹在 0.01..10000，服务器的校验范围）。另给 "new"（新玩家）= 全体玩家平均、强度 s0。
注意：先验估计的是“继续玩的概率”；服务器的汤普森回报是 0.6×死亡时刻区间得分 + 0.4×是否继续（弃局为 0），两者口径不同，
所以先验强度刻意取小（默认 s0=2、smax=8），让线上真实回报很快主导。
"""
from __future__ import annotations

import argparse
import os
import sys
from collections import Counter, defaultdict

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.insight.common import read_json, utf8_stdout, write_json  # noqa: E402


def build_matrix(rows: list[dict]):
    """返回 (players, recipes, N, K)：N 局数、K 继续局数（只计 continued 已知的局）。"""
    rows = [r for r in rows if r.get("continued") is not None and r.get("recipe")]
    players = sorted({r["playerId"] for r in rows})
    recipes = sorted({r["recipe"] for r in rows}, key=_recipe_sort_key)
    pi = {p: i for i, p in enumerate(players)}
    ri = {c: j for j, c in enumerate(recipes)}
    N = np.zeros((len(players), len(recipes)))
    K = np.zeros_like(N)
    for r in rows:
        N[pi[r["playerId"]], ri[r["recipe"]]] += 1
        K[pi[r["playerId"]], ri[r["recipe"]]] += 1 if r["continued"] else 0
    return players, recipes, N, K


def _recipe_sort_key(c: str):
    t, m, mode = c.split(":")
    return (t, int(m), mode)


def implicit_als(P: np.ndarray, C: np.ndarray, factors: int = 3, reg: float = 0.1, iters: int = 30, seed: int = 0,
                 tol: float = 1e-9):
    """带置信度的隐式 ALS。P、C 同形 [U,I]。返回 (X[U,f], Y[I,f], 每轮损失列表)。"""
    rng = np.random.default_rng(seed)
    U, I = P.shape
    X = rng.normal(0, 0.1, (U, factors))
    Y = rng.normal(0, 0.1, (I, factors))
    eye = np.eye(factors)
    losses = []

    def solve(A_fixed, Cm, Pm):
        # 对每一行 u：x_u = (Aᵀ C_u A + λI)⁻¹ Aᵀ C_u p_u
        out = np.empty((Cm.shape[0], factors))
        for u in range(Cm.shape[0]):
            cu = Cm[u]
            AtCA = (A_fixed.T * cu) @ A_fixed + reg * eye
            out[u] = np.linalg.solve(AtCA, (A_fixed.T * cu) @ Pm[u])
        return out

    for _ in range(iters):
        X = solve(Y, C, P)
        Y = solve(X, C.T, P.T)
        loss = float(np.sum(C * (P - X @ Y.T) ** 2) + reg * (np.sum(X ** 2) + np.sum(Y ** 2)))
        losses.append(loss)
        if len(losses) > 1 and abs(losses[-2] - losses[-1]) <= tol * max(1.0, losses[-2]):
            break
    return X, Y, losses


def player_persona(rows: list[dict], cluster_model: dict) -> dict:
    """玩家 → 画像名（玩家多数局所在的簇；聚类里没有的局跳过）。"""
    label_of = dict(zip(cluster_model["runIds"], cluster_model["labels"]))
    names = cluster_model["personaNames"]
    votes: dict[str, Counter] = defaultdict(Counter)
    for r in rows:
        if r["runId"] in label_of:
            votes[r["playerId"]][names[label_of[r["runId"]]]] += 1
    return {p: c.most_common(1)[0][0] for p, c in votes.items()}


def arm_of(recipe: str) -> str:
    t, m, _mode = recipe.split(":")
    return f"{t}:{m}"


def priors_from_factors(players, recipes, X, Y, N, persona_of: dict, s0: float = 2.0, smax: float = 8.0,
                        clip=(0.02, 0.98), mode: str = "standard") -> dict:
    """每个画像 × 臂的 [α, β]。只给指定模式（默认 standard，服务器推荐只挂到 standard 局）的配方。"""
    S = np.clip(X @ Y.T, *clip)
    groups: dict[str, list[int]] = defaultdict(list)
    for i, p in enumerate(players):
        if p in persona_of:
            groups[persona_of[p]].append(i)
    out: dict[str, dict[str, list[float]]] = {}

    def entry(idx, j):
        m = float(np.mean(S[idx, j]))
        s = s0 + min(float(np.sum(N[idx, j])), smax)
        return [round(max(0.01, m * s), 4), round(max(0.01, (1 - m) * s), 4)]

    for name, idx in sorted(groups.items()):
        out[name] = {arm_of(c): entry(idx, j) for j, c in enumerate(recipes) if c.endswith(":" + mode)}
    allidx = list(range(len(players)))
    out["new"] = {arm_of(c): [round(max(0.01, float(np.mean(S[allidx, j])) * s0), 4),
                              round(max(0.01, (1 - float(np.mean(S[allidx, j]))) * s0), 4)]
                  for j, c in enumerate(recipes) if c.endswith(":" + mode)}
    return out


def truth_check(rows, players, recipes, X, Y, prefs: dict) -> dict:
    """只对机器人：ALS 预测的继续率 vs 已知答案（preferences.json 的继续概率），按已知人格平均。"""
    from tools.insight.simulate_bandit import true_continue_prob

    persona_of = {}
    for r in rows:
        if r.get("persona"):
            persona_of[r["playerId"]] = r["persona"]
    S = X @ Y.T
    table, errs, hits = {}, [], 0
    for persona in sorted(set(persona_of.values())):
        idx = [i for i, p in enumerate(players) if persona_of.get(p) == persona]
        pred = {arm_of(c): float(np.mean(S[idx, j])) for j, c in enumerate(recipes)}
        truth = {a: true_continue_prob(prefs, persona, a.split(":")[0]) for a in pred}
        errs += [pred[a] - truth[a] for a in pred]
        best_pred = max(pred, key=pred.get)
        best_true = max(truth, key=truth.get)
        hits += best_pred == best_true
        table[persona] = {"pred": {a: round(v, 3) for a, v in pred.items()}, "truth": truth,
                          "bestPred": best_pred, "bestTrue": best_true}
    return {"perPersona": table, "rmse": float(np.sqrt(np.mean(np.square(errs)))) if errs else None,
            "bestArmHit": hits, "personas": len(table)}


def main(argv=None) -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(description="隐式 ALS → 画像 × 臂的 Beta 先验")
    ap.add_argument("--features", required=True)
    ap.add_argument("--cluster", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--side", choices=["bot", "human"], default=None, help="默认：与画像包质心来源相同")
    ap.add_argument("--factors", type=int, default=3)
    ap.add_argument("--alpha", type=float, default=5.0, help="置信度 c = 1 + α·局数")
    ap.add_argument("--reg", type=float, default=0.1)
    ap.add_argument("--iters", type=int, default=50)
    ap.add_argument("--s0", type=float, default=2.0)
    ap.add_argument("--smax", type=float, default=8.0)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--prefs", default=None, help="机器人已知答案（preferences.json），给出时做真值对照")
    a = ap.parse_args(argv)
    feats = read_json(a.features)
    clus = read_json(a.cluster)
    side = a.side or clus["insight"]["_meta"]["centroidSource"]
    rows = feats[side]
    model = clus[side]
    if model is None:
        raise SystemExit(f"cluster.json 里没有 {side} 模型")
    players, recipes, N, K = build_matrix(rows)
    if not players or not recipes:
        raise SystemExit("没有带“是否继续”标签的局")
    P = np.divide(K, N, out=np.zeros_like(K), where=N > 0)
    C = 1 + a.alpha * N
    f = min(a.factors, len(recipes))
    X, Y, losses = implicit_als(P, C, f, a.reg, a.iters, a.seed)
    persona_of = player_persona(rows, model)
    priors = priors_from_factors(players, recipes, X, Y, N, persona_of, a.s0, a.smax)
    out = {
        "side": side, "label": "AI 虚拟玩家" if side == "bot" else "真人",
        "players": len(players), "recipes": recipes, "observedCells": int(np.sum(N > 0)),
        "cells": int(N.size), "labeledRuns": int(N.sum()),
        "params": {"factors": f, "alpha": a.alpha, "reg": a.reg, "iters": len(losses), "s0": a.s0, "smax": a.smax},
        "losses": losses, "banditPriors": priors,
        "observedRate": {c: (float(K[:, j].sum() / N[:, j].sum()) if N[:, j].sum() else None) for j, c in enumerate(recipes)},
    }
    if a.prefs and side == "bot":
        out["truthCheck"] = truth_check(rows, players, recipes, X, Y, read_json(a.prefs))
    write_json(a.out, out)
    print(f"[{out['label']}] 玩家 {len(players)} × 配方 {len(recipes)}，观测格 {out['observedCells']}/{out['cells']}，"
          f"带标签局 {out['labeledRuns']}；ALS {len(losses)} 轮，损失 {losses[0]:.3f} → {losses[-1]:.3f}")
    if "truthCheck" in out:
        tc = out["truthCheck"]
        print(f"  已知答案对照：继续率 RMSE {tc['rmse']:.3f}，最佳臂命中 {tc['bestArmHit']}/{tc['personas']} 个人格")
    print(f"  画像先验：{', '.join(sorted(priors))} → {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
