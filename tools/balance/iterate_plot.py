"""自适应迭代的图：失衡指数与四招占比随补丁版本的变化（读 iterations.csv）。

用法：
    .venv/Scripts/python.exe -m tools.balance.iterate_plot --run tools/balance/runs/adapt-v7 [--out-dir docs/final-sprint/figures] [--tag v7]
输出：balance-adaptive-imbalance[-tag].png、balance-adaptive-shares[-tag].png。
数据全部来自 AI 虚拟玩家对局（不是真人数据）；冒烟/演练运行请用 --out-dir 指到运行目录，不要写进 docs 图目录。
"""
from __future__ import annotations

import argparse
import csv
import os
import sys
from typing import Sequence

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

import matplotlib  # noqa: E402

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

from tools.balance.common import PATTERN_ZH, PATTERNS, resolve, utf8_stdout  # noqa: E402
from tools.balance.plot import C_AFTER, C_BAND, C_BEFORE, C_TEXT, C_TEXT2, PATTERN_EN, setup_font, style_axes  # noqa: E402

PAT_COLORS = {"ring": "#257de0", "course": "#f47230", "mine": "#2a9d6f", "shower": "#8e5bd0"}
PAT_MARKERS = {"ring": "o", "course": "s", "mine": "^", "shower": "D"}


def read_rows(run: str) -> list[dict]:
    with open(os.path.join(resolve(run), "iterations.csv"), "r", encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def plot_imbalance(rows: list[dict], out: str, zh: bool, tag: str) -> None:
    fig, ax = plt.subplots(figsize=(6.2, 3.6))
    xs = [int(r["patch_version"]) for r in rows]
    nn = [float(r["imbalance_nn"]) for r in rows]
    pool = [float(r["imbalance_pool"]) for r in rows]
    ax.plot(xs, nn, "-o", color=C_BEFORE, lw=2, label="适应后 NN Boss" if zh else "Adapted NN Boss")
    ax.plot(xs, pool, "-s", color=C_AFTER, lw=2, label="混合 Boss 池" if zh else "Mixed Boss pool")
    for x, y in zip(xs, nn):
        ax.annotate("%.2f" % y, (x, y), textcoords="offset points", xytext=(0, 7), ha="center", fontsize=8, color=C_TEXT2)
    ax.set_xticks(xs)
    ax.set_xticklabels(["v%d" % x for x in xs])
    ax.set_ylim(bottom=0)
    ax.set_ylabel("失衡指数（四招占比偏离 15%–40% 的距离，越小越好）" if zh else "Imbalance index (lower is better)", fontsize=8.5)
    ax.set_title(("招数强度自适应迭代：失衡指数随补丁版本变化" if zh else "Adaptive iteration: imbalance index by patch version")
                 + (" [%s]" % tag if tag else ""), fontsize=10, color=C_TEXT)
    style_axes(ax)
    ax.legend(frameon=False, fontsize=8.5)
    fig.text(0.01, 0.01, "AI 虚拟玩家对局，非真人数据" if zh else "AI virtual players, not human data", fontsize=7.5, color=C_TEXT2)
    fig.tight_layout(rect=(0, 0.03, 1, 1))
    fig.savefig(out, dpi=160)
    plt.close(fig)


def plot_shares(rows: list[dict], out: str, zh: bool, tag: str) -> None:
    fig, axes = plt.subplots(1, 2, figsize=(10.2, 3.7), sharey=True)
    xs = [int(r["patch_version"]) for r in rows]
    for ax, key, title in ((axes[0], "energy_", "能量占比" if zh else "Energy share"),
                           (axes[1], "use_", "次数占比" if zh else "Use share")):
        ax.axhspan(0.15, 0.40, color=C_BAND, zorder=0)
        for p in PATTERNS:
            ys = [float(r[key + p]) for r in rows]
            ax.plot(xs, ys, "-" + PAT_MARKERS[p], color=PAT_COLORS[p], lw=2, ms=5,
                    label=PATTERN_ZH[p] if zh else PATTERN_EN[p])
        ax.set_xticks(xs)
        ax.set_xticklabels(["v%d" % x for x in xs])
        ax.set_ylim(0, 1)
        ax.set_title(title, fontsize=10, color=C_TEXT)
        style_axes(ax)
    axes[0].set_ylabel("适应后 NN Boss，档位加权" if zh else "Adapted NN Boss, tier-weighted", fontsize=9)
    axes[1].legend(frameon=False, fontsize=8.5, loc="upper right")
    fig.suptitle(("四招占比随补丁版本变化（灰带 = 目标区间 15%–40%）" if zh else "Pattern shares by patch version (band = target 15%-40%)")
                 + (" [%s]" % tag if tag else ""), fontsize=10.5, color=C_TEXT)
    fig.text(0.01, 0.01, "AI 虚拟玩家对局，非真人数据" if zh else "AI virtual players, not human data", fontsize=7.5, color=C_TEXT2)
    fig.tight_layout(rect=(0, 0.03, 1, 0.94))
    fig.savefig(out, dpi=160)
    plt.close(fig)


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="自适应迭代的图")
    ap.add_argument("--run", required=True)
    ap.add_argument("--out-dir", default=os.path.join("docs", "final-sprint", "figures"))
    ap.add_argument("--tag", default="", help="文件名与标题后缀，例如 v7 或 smoke")
    a = ap.parse_args(argv)
    utf8_stdout()
    rows = read_rows(a.run)
    if not rows:
        raise SystemExit("iterations.csv 没有数据")
    zh = setup_font()
    od = resolve(a.out_dir)
    os.makedirs(od, exist_ok=True)
    suf = ("-" + a.tag) if a.tag else ""
    p1, p2 = os.path.join(od, "balance-adaptive-imbalance%s.png" % suf), os.path.join(od, "balance-adaptive-shares%s.png" % suf)
    plot_imbalance(rows, p1, zh, a.tag)
    plot_shares(rows, p2, zh, a.tag)
    print(p1)
    print(p2)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
