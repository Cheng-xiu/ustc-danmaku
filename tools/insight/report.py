"""出图：PCA 聚类散点、混淆矩阵、遗憾曲线、画像占比 → docs/final-sprint/figures/。

用法：
    .venv/Scripts/python.exe -m tools.insight.report --cluster runs/x/cluster.json --bandit runs/x/bandit.json
        [--bandit-server runs/x/bandit_server.json] [--out docs/final-sprint/figures] [--prefix insight_]

每张图的标题都写明数据来源：“AI 虚拟玩家（n=…）”或“真人（n=…）”；遗憾曲线标“模拟用户（已知偏好）”。
配色取参考调色板（dataviz 技能 references/palette.md 浅色模式）：分类色按固定顺序，散点另用不同标记形状作第二编码；
混淆矩阵用单色蓝顺序色阶；文字用墨色，不用系列色。
"""
from __future__ import annotations

import argparse
import os
import sys

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

import matplotlib  # noqa: E402

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib import font_manager, ticker  # noqa: E402,F401
from matplotlib.colors import LinearSegmentedColormap  # noqa: E402

from tools.insight.common import PERSONA_LABELS, read_json, resolve, utf8_stdout, write_json  # noqa: E402

SERIES = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"]
MARKERS = ["o", "s", "^", "D", "v", "P", "X", "*"]
INK, INK2, GRID = "#191919", "#666666", "#e7e7e7"
BLUE_RAMP = ["#ffffff", "#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"]
ZH_FONTS = ("Microsoft YaHei", "SimHei", "DengXian", "Microsoft JhengHei", "Noto Sans CJK SC", "Source Han Sans SC")
POLICY_ZH = {
    "random": "随机推荐", "epsilon_greedy_0.1": "ε-greedy（ε=0.1）", "thompson_flat": "汤普森（平坦先验）",
    "thompson_als_prior": "汤普森（ALS 先验）", "fixed_best_per_key": "参考：每画像固定最优臂",
}
POLICY_STYLE = {
    "random": (SERIES[7], "-"), "epsilon_greedy_0.1": (SERIES[3], "-"), "thompson_flat": (SERIES[0], "-"),
    "thompson_als_prior": (SERIES[2], "-"), "fixed_best_per_key": (INK2, "--"),
}


def setup_font() -> str | None:
    names = {f.name for f in font_manager.fontManager.ttflist}
    for n in ZH_FONTS:
        if n in names:
            plt.rcParams["font.sans-serif"] = [n, "DejaVu Sans"]
            plt.rcParams["axes.unicode_minus"] = False
            return n
    return None


def style(ax, grid_axis="y"):
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)
    for s in ("left", "bottom"):
        ax.spines[s].set_color(GRID)
    ax.tick_params(colors=INK2, labelsize=9)
    if grid_axis:
        ax.grid(axis=grid_axis, color=GRID, linewidth=0.8)
        ax.set_axisbelow(True)


def title(ax, main: str, sub: str):
    ax.set_title(main, loc="left", fontsize=12, color=INK, pad=22 + 12 * sub.count(chr(10)))
    ax.text(0, 1.02, sub, transform=ax.transAxes, fontsize=9, color=INK2, va="bottom")


def side_label(side: str, n: int) -> str:
    return f"AI 虚拟玩家（n={n} 局）" if side == "bot" else f"真人（n={n} 局）"


def fig_scatter(model: dict, side: str, path: str):
    from sklearn.decomposition import PCA

    Z = np.array(model["Z"])
    labels = np.array(model["labels"])
    pca = PCA(n_components=2, random_state=0).fit(Z)
    P = pca.transform(Z)
    C = pca.transform(np.array(model["centersZ"]))
    fig, ax = plt.subplots(figsize=(7.2, 5.2), dpi=150)
    for c, name in enumerate(model["personaNames"]):
        m = labels == c
        ax.scatter(P[m, 0], P[m, 1], s=22, c=SERIES[c % 8], marker=MARKERS[c % 8], edgecolors="#ffffff", linewidths=0.6,
                   label=f"{name}（{int(m.sum())}）", alpha=0.9)
        ax.annotate(name, C[c], xytext=(6, 6), textcoords="offset points", fontsize=9, color=INK,
                    bbox=dict(boxstyle="round,pad=0.2", fc="#ffffff", ec=GRID, lw=0.6))
        ax.scatter(*C[c], s=90, c=SERIES[c % 8], marker=MARKERS[c % 8], edgecolors=INK, linewidths=1.2, zorder=5)
    ev = pca.explained_variance_ratio_
    ax.set_xlabel(f"主成分 1（{ev[0]:.0%} 方差）", color=INK2, fontsize=9)
    ax.set_ylabel(f"主成分 2（{ev[1]:.0%} 方差）", color=INK2, fontsize=9)
    style(ax, "both")
    sil = model["silhouette"][str(model["k"])] if str(model["k"]) in model["silhouette"] else model["silhouette"][model["k"]]
    title(ax, f"玩家画像聚类（PCA 投影）—{side_label(side, len(labels))}",
          f"k-means k={model['k']}（轮廓系数 {sil:.3f}），{len(model['featureNames'])} 维标准化特征；大标记为质心")
    ax.legend(frameon=False, fontsize=8, labelcolor=INK2, loc="best")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def fig_confusion(model: dict, path: str):
    v = model["validation"]
    M = np.array(v["confusion"])
    order = v["personaOrder"]
    fig, ax = plt.subplots(figsize=(7.2, 5.4), dpi=150)
    cmap = LinearSegmentedColormap.from_list("blue", BLUE_RAMP)
    ax.imshow(M, cmap=cmap, aspect="auto", vmin=0, vmax=max(1, M.max()))
    for i in range(M.shape[0]):
        for j in range(M.shape[1]):
            if M[i, j]:
                ax.text(j, i, str(M[i, j]), ha="center", va="center", fontsize=9,
                        color="#ffffff" if M[i, j] > 0.55 * M.max() else INK)
    matched = {(order.index(p), c) for p, c in v["matchedPairs"]}
    for i, j in matched:
        ax.add_patch(plt.Rectangle((j - 0.5, i - 0.5), 1, 1, fill=False, ec=SERIES[1], lw=2))
    ax.set_xticks(range(M.shape[1]), [f"簇{j}\n{n}" for j, n in enumerate(model["personaNames"])], fontsize=8, color=INK2)
    ax.set_yticks(range(M.shape[0]), [f"{PERSONA_LABELS.get(p, p)}（{p}）" for p in order], fontsize=8, color=INK2)
    for s in ax.spines.values():
        s.set_visible(False)
    title(ax, f"已知人格 vs 聚类结果—{side_label('bot', int(M.sum()))}",
          f"匈牙利匹配准确率 {v['matchedAccuracy']:.1%}（k={M.shape[1]} 时上限 {v['matchedAccuracyCeiling']:.1%}），"
          f"纯度 {v['purity']:.1%}，ARI {v['ari']:.2f}；橙框为匹配对")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def fig_regret(doc: dict, path: str):
    fig, ax = plt.subplots(figsize=(8.4, 5.0), dpi=150)
    xs = np.array(doc["rounds"]) + 1
    ends = []
    for name, s in doc["policies"].items():
        color, ls = POLICY_STYLE.get(name, (INK2, ":"))
        mean = np.array(s["mean"])
        ax.fill_between(xs, s["lo"], s["hi"], color=color, alpha=0.12, linewidth=0)
        ax.plot(xs, mean, color=color, lw=2, ls=ls, label=POLICY_ZH.get(name, name))
        ends.append((mean[-1], name, color))
    # 末端直接标注（避免重叠：按终值排序后至少相隔一定距离）
    ends.sort()
    ymax = max(e[0] for e in ends) or 1
    last_y = -1e9
    for y, name, color in ends:
        yy = max(y, last_y + 0.045 * ymax)
        ax.text(xs[-1] * 1.01, yy, f"{POLICY_ZH.get(name, name)} {y:.0f}", fontsize=8, color=INK, va="center")
        last_y = yy
    ax.set_xlim(1, xs[-1] * 1.33)
    ax.set_xlabel("推荐轮次（每轮一名模拟用户）", color=INK2, fontsize=9)
    ax.set_ylabel("累计遗憾（期望回报差之和）", color=INK2, fontsize=9)
    style(ax)
    rw = "回报=是否继续玩" if doc["reward"] == "continue" else "回报=服务器合成（0.6×死亡区间+0.4×继续）"
    title(ax, "推荐策略的累计遗憾—模拟用户（已知偏好，非真人）",
          f"{doc['seeds']} 个种子均值，阴影为 2.5%–97.5% 分位；{rw}" + chr(10) + "画像判错按 AI 虚拟玩家聚类的混淆矩阵模拟")
    ax.legend(frameon=False, fontsize=8, labelcolor=INK2, loc="upper left")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def fig_share(model: dict, side: str, path: str, truth_rows: list | None = None):
    names = model["personaNames"]
    shares = [model["share"][n] for n in names]
    order = np.argsort(shares)
    fig, ax = plt.subplots(figsize=(6.4, 0.55 * len(names) + 1.6), dpi=150)
    ax.barh(range(len(names)), [shares[i] for i in order], color=SERIES[0], height=0.6)
    for y, i in enumerate(order):
        ax.text(shares[i] + 0.005, y, f"{shares[i]:.0%}", va="center", fontsize=9, color=INK)
    ax.set_yticks(range(len(names)), [names[i] for i in order], fontsize=9, color=INK2)
    ax.set_xlim(0, max(shares) * 1.2)
    ax.xaxis.set_major_formatter(ticker.PercentFormatter(1.0, decimals=0))
    style(ax, "x")
    title(ax, f"画像占比—{side_label(side, len(model['labels']))}", "按局计；名字由质心特征规则自动命名（规则见 tools/insight/cluster.py）")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def main(argv=None) -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(description="第三环出图")
    ap.add_argument("--cluster", required=True)
    ap.add_argument("--bandit", default=None)
    ap.add_argument("--bandit-server", default=None)
    ap.add_argument("--out", default=os.path.join("docs", "final-sprint", "figures"))
    ap.add_argument("--prefix", default="insight_")
    a = ap.parse_args(argv)
    font = setup_font()
    out = resolve(a.out)
    os.makedirs(out, exist_ok=True)
    clus = read_json(a.cluster)
    made = []

    def p(name):
        made.append(os.path.join(out, a.prefix + name))
        return made[-1]

    for side in ("bot", "human"):
        m = clus.get(side)
        if not m:
            continue
        fig_scatter(m, side, p(f"{side}_pca.png"))
        fig_share(m, side, p(f"{side}_share.png"))
        if side == "bot" and m.get("validation"):
            fig_confusion(m, p("bot_confusion.png"))
    if a.bandit:
        fig_regret(read_json(a.bandit), p("regret_continue.png"))
    if a.bandit_server:
        fig_regret(read_json(a.bandit_server), p("regret_server.png"))
    print(f"字体 {font}；输出 {len(made)} 张：")
    for f in made:
        try:
            print("  " + os.path.relpath(f, resolve(".")))
        except ValueError:  # 不同盘符
            print("  " + f)
    return 0


if __name__ == "__main__":
    sys.exit(main())
