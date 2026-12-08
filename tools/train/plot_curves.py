"""从训练 CSV 画曲线（matplotlib，英文标签；--zh 时尝试中文字体）。

  python -m tools.train.plot_curves tools/train/runs/toy/log.csv --out tools/train/runs/toy/curves.png
  python -m tools.train.plot_curves a/log.csv b/log.csv --labels A B --out cmp.png

默认画 6 个面板：训练回报、评估回报、策略熵、近似 KL、价值解释方差、各 train_/eval_ 局终指标。
训练曲线为原始值（细、淡）加滑动平均（粗）；评估点是实心圆点连线。空白单元格视为缺失。
"""
from __future__ import annotations

import argparse
import csv
import sys
from typing import Dict, List, Sequence

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

# 取自 dataviz 参考调色板（浅色底）：蓝、橙、水绿、黄
SERIES = ["#257de0", "#f47230", "#00b894", "#f2a600", "#6a4ce2"]
INK, MUTED, GRID = "#191919", "#666666", "#e6e6e6"


def read_csv(path: str) -> Dict[str, np.ndarray]:
    with open(path, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    cols: Dict[str, np.ndarray] = {}
    for k in rows[0].keys():
        vals = []
        for r in rows:
            v = r[k]
            try:
                vals.append(float(v) if v != "" else np.nan)
            except ValueError:
                vals.append(np.nan)
        cols[k] = np.array(vals, dtype=np.float64)
    return cols


def smooth(y: np.ndarray, k: int) -> np.ndarray:
    out = np.full_like(y, np.nan)
    for i in range(len(y)):
        w = y[max(0, i - k + 1):i + 1]
        w = w[~np.isnan(w)]
        if len(w):
            out[i] = w.mean()
    return out


def _style(ax, title: str, xlabel: str, ylabel: str):
    ax.set_title(title, loc="left", fontsize=10, color=INK)
    ax.set_xlabel(xlabel, fontsize=8, color=MUTED)
    ax.set_ylabel(ylabel, fontsize=8, color=MUTED)
    ax.grid(True, color=GRID, linewidth=0.6)
    ax.set_axisbelow(True)
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)
    for s in ("left", "bottom"):
        ax.spines[s].set_color(GRID)
    ax.tick_params(colors=MUTED, labelsize=8)


def plot(csvs: Sequence[str], labels: Sequence[str], out: str, window: int = 10, zh: bool = False) -> None:
    if zh:
        plt.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
        plt.rcParams["axes.unicode_minus"] = False
    data = [read_csv(p) for p in csvs]
    T = (lambda en, cn: cn if zh else en)
    metric_keys: List[str] = []
    for d in data:
        for k in d:
            if k.startswith("eval_") and k not in ("eval_return", "eval_length") and k not in metric_keys:
                metric_keys.append(k)
    panels = [
        ("mean_return", T("Training return (rolling mean)", "训练回报（滑动平均）"), True),
        ("eval_return", T("Held-out evaluation return (argmax policy)", "留出种子评估回报（argmax）"), False),
        ("entropy", T("Policy entropy", "策略熵"), True),
        ("approx_kl", T("Approx KL per update", "近似 KL"), True),
        ("explained_var", T("Value explained variance", "价值解释方差"), True),
        ("eval_length", T("Held-out episode length", "留出评估局长"), False),
    ]
    extra = metric_keys[:3]
    n = len(panels) + len(extra)
    ncol = 3
    nrow = (n + ncol - 1) // ncol
    fig, axes = plt.subplots(nrow, ncol, figsize=(4.6 * ncol, 3.2 * nrow), facecolor="white")
    axes = np.atleast_1d(axes).ravel()
    xl = T("env steps", "环境步数")
    for ax, (key, title, smoothed) in zip(axes, panels):
        _style(ax, title, xl, "")
        for i, d in enumerate(data):
            if key not in d:
                continue
            x, y = d["env_steps"], d[key]
            c = SERIES[i % len(SERIES)]
            if smoothed:
                ax.plot(x, y, color=c, alpha=0.22, linewidth=0.8)
                ax.plot(x, smooth(y, window), color=c, linewidth=1.8, label=labels[i])
            else:
                ok = ~np.isnan(y)
                ax.plot(x[ok], y[ok], color=c, linewidth=1.8, marker="o", markersize=3.5, label=labels[i])
    for ax, key in zip(axes[len(panels):], extra):
        _style(ax, key.replace("eval_", "") + T(" (held-out eval)", "（留出评估）"), xl, "")
        for i, d in enumerate(data):
            if key in d:
                ok = ~np.isnan(d[key])
                ax.plot(d["env_steps"][ok], d[key][ok], color=SERIES[i % len(SERIES)], linewidth=1.8,
                        marker="o", markersize=3.5, label=labels[i])
    for ax in axes[n:]:
        ax.axis("off")
    if len(data) > 1:
        axes[0].legend(frameon=False, fontsize=8)
    fig.tight_layout()
    fig.savefig(out, dpi=140)
    plt.close(fig)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="python -m tools.train.plot_curves")
    p.add_argument("csv", nargs="+")
    p.add_argument("--labels", nargs="+", default=None)
    p.add_argument("--out", required=True)
    p.add_argument("--window", type=int, default=10, help="滑动平均窗口（更新次数）")
    p.add_argument("--zh", action="store_true")
    a = p.parse_args(argv)
    labels = a.labels or [c.replace("\\", "/").split("/")[-2] if "/" in c.replace("\\", "/") else c for c in a.csv]
    if len(labels) != len(a.csv):
        raise SystemExit("--labels 数量须与 CSV 一致")
    plot(a.csv, labels, a.out, a.window, a.zh)
    print("wrote", a.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
