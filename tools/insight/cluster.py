"""画像聚类：标准化 → k-means（k=3..5 按轮廓系数选）→ 按质心特征给画像命名 → 服务器画像包的 centroids。

用法：
    .venv/Scripts/python.exe -m tools.insight.cluster --features runs/x/features.json --out runs/x/cluster.json

真人与 AI 虚拟玩家分开建模。真人局数不足（默认 < --min-human 30 局）时不建真人模型，
画像包的质心改用“机器人质心”，并在输出的 `_meta.centroidSource` 标明 'bot'。

命名规则（写死在 ARCHETYPES，按标准化质心 z 打分）：
  对每个原型 a 和每个质心 c：score(a, c) = Σ_f w[a][f]·z[c][f] / Σ_f |w[a][f]|（只计质心里有的特征）；
  “均衡型”特殊：score = 0.5 − 0.5·mean_f |z[c][f]|（离总体中心越近越高）。
  然后用匈牙利算法在 k 个质心与 8 个原型之间求总分最大的一一指派，保证名字不重复。
  原型（权重）：
    莽夫型    与学生距离 −1、进攻强化 +1、移动占比 +0.5、桃李苑占比 +0.5
    控场型    课表占比 +1、淋浴占比 +0.5、与学生距离 +0.3
    精算型    满能量空转 +1、经济强化 +1、淋浴占比 +0.5、被拒率 −0.5
    养生型    与学生距离 +1、生存强化 +0.5、每分钟击倒 −0.5、移动占比 −0.3
    桃李专精型 桃李苑占比 +1.5
    金矿专精型 金矿占比 +1.5
    乱按型    被拒率 +1、移动占比 +0.5
    均衡型    见上
已知人格（仅机器人）→ 期望名：brute 莽夫型、control 控场型、accountant 精算型、wellness 养生型、ring_fan 桃李专精型、
mine_fan 金矿专精型、masher 乱按型、balanced 均衡型（用于“命名一致率”）。
"""
from __future__ import annotations

import argparse
import os
import sys

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.insight.common import PERSONA_ORDER, read_json, utf8_stdout, write_json  # noqa: E402

ARCHETYPES: dict[str, dict[str, float]] = {
    "莽夫型": {"meanNearestDist": -1.0, "perkAttack": 1.0, "moveShare": 0.5, "ringShare": 0.5},
    "控场型": {"courseShare": 1.0, "showerShare": 0.5, "meanNearestDist": 0.3},
    "精算型": {"idleFullShare": 1.0, "perkEconomy": 1.0, "showerShare": 0.5, "rejectRate": -0.5},
    "养生型": {"meanNearestDist": 1.0, "perkSurvive": 0.5, "killsPerMin": -0.5, "moveShare": -0.3},
    "桃李专精型": {"ringShare": 1.5},
    "金矿专精型": {"mineShare": 1.5},
    "乱按型": {"rejectRate": 1.0, "moveShare": 0.5},
    "均衡型": {},
}
EXPECTED_NAME = {
    "brute": "莽夫型", "control": "控场型", "accountant": "精算型", "wellness": "养生型",
    "ring_fan": "桃李专精型", "mine_fan": "金矿专精型", "masher": "乱按型", "balanced": "均衡型",
}


# ------------------------------------------------------------ 数据准备
def feature_matrix(rows: list[dict], names: list[str], max_missing: float = 0.2):
    """选特征（缺失率 ≤ max_missing 且方差非零），缺失用列中位数填补。返回 (X, 用到的特征名, 选择说明)。"""
    raw = np.array([[np.nan if r["features"].get(k) is None else float(r["features"][k]) for k in names] for r in rows],
                   dtype=float).reshape(len(rows), len(names))
    used, notes = [], {}
    for j, k in enumerate(names):
        col = raw[:, j]
        miss = float(np.mean(np.isnan(col))) if len(col) else 1.0
        if miss > max_missing:
            notes[k] = f"缺失率 {miss:.2f} > {max_missing}，不用"
            continue
        if np.nanstd(col) < 1e-9:
            notes[k] = "方差为 0，不用"
            continue
        used.append(j)
    X = raw[:, used]
    for j in range(X.shape[1]):
        col = X[:, j]
        if np.isnan(col).any():
            col[np.isnan(col)] = np.nanmedian(col)
    return X, [names[j] for j in used], notes


def standardize(X: np.ndarray):
    mean = X.mean(axis=0)
    std = X.std(axis=0)
    std = np.where(std < 1e-9, 1.0, std)
    return (X - mean) / std, mean, std


# ------------------------------------------------------------ k 选择
def choose_k(Z: np.ndarray, ks=(3, 4, 5), seed: int = 0, n_init: int = 20):
    """对每个 k 跑 k-means，按轮廓系数最大选 k（并列取较小 k）。返回 (best_k, {k: 轮廓系数}, {k: 模型})。"""
    from sklearn.cluster import KMeans
    from sklearn.metrics import silhouette_score

    scores, models = {}, {}
    for k in ks:
        if k >= len(Z):
            continue
        km = KMeans(n_clusters=k, n_init=n_init, random_state=seed).fit(Z)
        if len(set(km.labels_)) < 2:
            continue
        scores[k] = float(silhouette_score(Z, km.labels_))
        models[k] = km
    if not scores:
        raise ValueError("样本太少，无法聚类")
    best = max(scores, key=lambda k: (round(scores[k], 12), -k))
    return best, scores, models


# ------------------------------------------------------------ 命名
def archetype_scores(z_centers: np.ndarray, used: list[str]) -> np.ndarray:
    names = list(ARCHETYPES)
    S = np.zeros((len(z_centers), len(names)))
    for c, z in enumerate(z_centers):
        for a, arch in enumerate(names):
            w = ARCHETYPES[arch]
            if not w:
                S[c, a] = 0.5 - 0.5 * float(np.mean(np.abs(z)))
                continue
            num = sum(wf * z[used.index(f)] for f, wf in w.items() if f in used)
            den = sum(abs(wf) for f, wf in w.items() if f in used)
            S[c, a] = num / den if den > 0 else -1.0
    return S


def name_clusters(z_centers: np.ndarray, used: list[str]) -> list[str]:
    """匈牙利算法：质心 ↔ 原型一一指派，总分最大。"""
    from scipy.optimize import linear_sum_assignment

    S = archetype_scores(z_centers, used)
    rows, cols = linear_sum_assignment(-S)
    arch = list(ARCHETYPES)
    out = [""] * len(z_centers)
    for r, c in zip(rows, cols):
        out[r] = arch[c]
    return out


# ------------------------------------------------------------ 验证（只对机器人：已知人格）
def confusion(true_labels: list[str], clusters: np.ndarray, label_order: list[str], k: int) -> np.ndarray:
    M = np.zeros((len(label_order), k), dtype=int)
    for t, c in zip(true_labels, clusters):
        M[label_order.index(t), int(c)] += 1
    return M


def matched_accuracy(M: np.ndarray) -> tuple[float, list[tuple[int, int]]]:
    """匈牙利匹配后的准确率：已知人格与簇一一配对（矩形矩阵时最多配 min(行,列) 对），配上的计数之和 / 总数。"""
    from scipy.optimize import linear_sum_assignment

    r, c = linear_sum_assignment(-M)
    total = M.sum()
    return (float(M[r, c].sum() / total) if total else 0.0), list(zip(r.tolist(), c.tolist()))


def purity(M: np.ndarray) -> float:
    """每个簇取多数人格的占比之和 / 总数（允许多个簇对应同一人格）。"""
    total = M.sum()
    return float(M.max(axis=0).sum() / total) if total else 0.0


def validate_bots(rows: list[dict], labels: np.ndarray, k: int, names_by_cluster: list[str]) -> dict:
    from sklearn.metrics import adjusted_rand_score, normalized_mutual_info_score

    true = [r["persona"] for r in rows]
    order = [p for p in PERSONA_ORDER if p in set(true)] + sorted(set(true) - set(PERSONA_ORDER))
    M = confusion(true, labels, order, k)
    acc, pairs = matched_accuracy(M)
    name_hits = sum(1 for t, c in zip(true, labels) if EXPECTED_NAME.get(t) == names_by_cluster[int(c)])
    return {
        "personaOrder": order, "confusion": M.tolist(), "matchedAccuracy": acc,
        "matchedPairs": [[order[a], int(b)] for a, b in pairs],
        "matchedAccuracyCeiling": float(sum(sorted(M.sum(axis=1).tolist(), reverse=True)[:k]) / M.sum()) if M.sum() else 0.0,
        "purity": purity(M), "ari": float(adjusted_rand_score(true, labels)), "nmi": float(normalized_mutual_info_score(true, labels)),
        "nameAgreement": name_hits / len(true) if true else 0.0,
    }


# ------------------------------------------------------------ 建模
def fit(rows: list[dict], feature_names: list[str], ks=(3, 4, 5), seed: int = 0, max_missing: float = 0.2) -> dict:
    X, used, notes = feature_matrix(rows, feature_names, max_missing)
    Z, mean, std = standardize(X)
    k, sil, models = choose_k(Z, ks, seed)
    km = models[k]
    zc = km.cluster_centers_
    names = name_clusters(zc, used)
    centers_raw = zc * std + mean
    labels = km.labels_
    share = {names[c]: float(np.mean(labels == c)) for c in range(k)}
    return {
        "k": k, "silhouette": sil, "featureNames": used, "featureNotes": notes,
        "mean": mean.tolist(), "std": std.tolist(), "centersZ": zc.tolist(), "centers": centers_raw.tolist(),
        "personaNames": names, "labels": labels.tolist(), "share": share,
        "archetypeScores": archetype_scores(zc, used).round(4).tolist(), "archetypeOrder": list(ARCHETYPES),
        "Z": Z.tolist(),
    }


def insight_centroids(model: dict) -> dict:
    """服务器 POST /api/admin/insight 的 centroids（apps/server/README.md 的格式；中心为原始单位，mean/std 用于标准化）。"""
    return {"featureNames": model["featureNames"], "mean": model["mean"], "std": model["std"], "centers": model["centers"]}


def main(argv=None) -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(description="画像聚类（真人与 AI 虚拟玩家分开）")
    ap.add_argument("--features", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--min-human", type=int, default=30, help="真人局数低于此值不建真人模型")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--max-missing", type=float, default=0.2)
    ap.add_argument("--k-min", type=int, default=3)
    ap.add_argument("--k-max", type=int, default=5)
    ap.add_argument("--diag-k", type=int, default=8, help="机器人诊断：额外按已知人格数强制聚 k 类（只报告，不下发）")
    a = ap.parse_args(argv)
    doc = read_json(a.features)
    fnames = doc["featureNames"]
    ks = tuple(range(a.k_min, a.k_max + 1))
    result: dict = {"note": "bot = AI 虚拟玩家；human = 真人（未声明为机器人）。两者分开建模。", "bot": None, "human": None}

    bots = doc["bot"]
    if len(bots) >= max(ks) + 1:
        m = fit(bots, fnames, ks, a.seed, a.max_missing)
        if all(r.get("persona") for r in bots):
            m["validation"] = validate_bots(bots, np.array(m["labels"]), m["k"], m["personaNames"])
            if a.diag_k and len(bots) > a.diag_k:
                from sklearn.cluster import KMeans
                from sklearn.metrics import silhouette_score
                Z = np.array(m["Z"])
                kmd = KMeans(n_clusters=a.diag_k, n_init=20, random_state=a.seed).fit(Z)
                diag = validate_bots(bots, kmd.labels_, a.diag_k, [""] * a.diag_k)
                diag.pop("nameAgreement", None)
                diag["k"] = a.diag_k
                diag["silhouette"] = float(silhouette_score(Z, kmd.labels_))
                m["diagnosticForcedK"] = diag
        m["runIds"] = [r["runId"] for r in bots]
        m["players"] = [r["playerId"] for r in bots]
        result["bot"] = m
    humans = doc["human"]
    if len(humans) >= a.min_human:
        m = fit(humans, fnames, ks, a.seed, a.max_missing)
        m["runIds"] = [r["runId"] for r in humans]
        m["players"] = [r["playerId"] for r in humans]
        result["human"] = m
    else:
        result["humanSkipped"] = f"真人局数 {len(humans)} < {a.min_human}，不建真人模型"

    src = "human" if result["human"] else ("bot" if result["bot"] else None)
    if src is None:
        raise SystemExit("真人与机器人数据都不足以聚类")
    chosen = result[src]
    result["insight"] = {
        "centroids": insight_centroids(chosen),
        "personaNames": chosen["personaNames"],
        "_meta": {
            "centroidSource": src,
            "centroidSourceNote": ("质心来自真人数据" if src == "human"
                                   else "真人数据不足，质心先用 AI 虚拟玩家（机器人）质心；有足够真人数据后应重新聚类替换"),
            "k": chosen["k"], "silhouette": chosen["silhouette"][chosen["k"]] if isinstance(chosen["silhouette"], dict) else None,
            "nRuns": len(chosen["labels"]),
        },
    }
    write_json(a.out, result)
    for side in ("bot", "human"):
        m = result[side]
        if not m:
            continue
        sil = ", ".join(f"k={k}:{v:.3f}" for k, v in m["silhouette"].items())
        print(f"[{'AI 虚拟玩家' if side == 'bot' else '真人'}] n={len(m['labels'])} 特征 {len(m['featureNames'])} 维；轮廓系数 {sil} → k={m['k']}")
        print("  画像：" + "、".join(f"{n} {m['share'][n]:.0%}" for n in m["personaNames"]))
        if m.get("validation"):
            v = m["validation"]
            print(f"  已知人格验证：匈牙利匹配准确率 {v['matchedAccuracy']:.3f}（k={m['k']} 时上限 {v['matchedAccuracyCeiling']:.3f}），"
                  f"纯度 {v['purity']:.3f}，ARI {v['ari']:.3f}，NMI {v['nmi']:.3f}，命名一致率 {v['nameAgreement']:.3f}")
        if m.get("diagnosticForcedK"):
            d = m["diagnosticForcedK"]
            print(f"  诊断（强制 k={d['k']}）：匹配准确率 {d['matchedAccuracy']:.3f}，纯度 {d['purity']:.3f}，ARI {d['ari']:.3f}，轮廓 {d['silhouette']:.3f}")
    if result.get("humanSkipped"):
        print("[真人] " + result["humanSkipped"])
    print(f"画像包质心来源：{src} → {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
