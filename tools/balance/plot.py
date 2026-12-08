"""第二环的图：不平衡指标随版本下降、四招能量占比前后对照、CMA-ES 搜索曲线。

用法：
    .venv/Scripts/python.exe -m tools.balance.plot versions --evidence v7/evidence_v7.json v8/evidence_v8.json
    .venv/Scripts/python.exe -m tools.balance.plot shares   --evidence <run>/patch/evidence_v7.json
    .venv/Scripts/python.exe -m tools.balance.plot search   --run <run>
默认输出到 docs/final-sprint/figures/（--out-dir 可改）。有中文字体（微软雅黑/黑体/等线）就用中文标签，否则用英文。
图中数据全部来自 AI 虚拟玩家对局；演练证据会在标题里标“演练”。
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
from matplotlib import font_manager  # noqa: E402

from tools.balance.common import PATTERN_ZH, PATTERNS, read_json, resolve, utf8_stdout  # noqa: E402

DEFAULT_OUT = os.path.join("docs", "final-sprint", "figures")
# 参考调色板（dataviz 技能 references/palette.md，浅色模式前两槽）+ 文本墨色
C_BEFORE, C_AFTER = "#257de0", "#f47230"
C_TEXT, C_TEXT2, C_GRID, C_BAND = "#191919", "#666666", "#e6e6e6", "#eeeeee"
ZH_FONTS = ("Microsoft YaHei", "SimHei", "DengXian", "Noto Sans CJK SC", "Source Han Sans SC")
PATTERN_EN = {"ring": "Ring", "course": "Course", "mine": "Mine", "shower": "Shower"}


def setup_font() -> bool:
    names = {f.name for f in font_manager.fontManager.ttflist}
    for n in ZH_FONTS:
        if n in names:
            plt.rcParams["font.sans-serif"] = [n, "DejaVu Sans"]
            plt.rcParams["axes.unicode_minus"] = False
            return True
    return False


def style_axes(ax) -> None:
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)
    for s in ("left", "bottom"):
        ax.spines[s].set_color(C_GRID)
    ax.tick_params(colors=C_TEXT2, labelsize=9)
    ax.yaxis.grid(True, color=C_GRID, linewidth=0.8)
    ax.set_axisbelow(True)


def T(zh: bool, a: str, b: str) -> str:
    return a if zh else b


def metric_row(ev: dict, name: str) -> dict:
    for r in ev["metrics"]:
        if r["metric"] == name:
            return r
    raise KeyError(name)


def plot_versions(evidence_paths: Sequence[str], out_dir: str, zh: bool) -> str:
    """不平衡指标（目标值、占比惩罚、效率离散度）随补丁版本的变化；误差线为留出 95% 自助区间。"""
    evs = sorted((read_json(resolve(p)) for p in evidence_paths), key=lambda e: e["patch_version"])
    panels = [("objective.total", T(zh, "目标函数总值", "Objective total")),
              ("objective.share", T(zh, "四招占比惩罚", "Share penalty")),
              ("objective.efficiency_cv", T(zh, "单位能量收益离散度", "Efficiency CV"))]
    fig, axes = plt.subplots(1, 3, figsize=(10.5, 3.4))
    dry = any(e.get("dryrun") for e in evs)
    for ax, (m, title) in zip(axes, panels):
        xs, ys, lo, hi, labels = [], [], [], [], []
        first = metric_row(evs[0], m)
        xs.append(evs[0]["base_patch"]["version"])
        ys.append(first["before"])
        lo.append(first["before"] - first["before_ci95"][0])
        hi.append(first["before_ci95"][1] - first["before"])
        for e in evs:
            r = metric_row(e, m)
            xs.append(e["patch_version"])
            ys.append(r["after"])
            lo.append(r["after"] - r["after_ci95"][0])
            hi.append(r["after_ci95"][1] - r["after"])
        ax.errorbar(xs, ys, yerr=[lo, hi], color=C_BEFORE, linewidth=2, marker="o", markersize=7,
                    capsize=4, elinewidth=1.2, markeredgecolor="white", markeredgewidth=1.5)
        for x, y in zip(xs, ys):
            ax.annotate("%.3f" % y, (x, y), textcoords="offset points", xytext=(8, 4), fontsize=8, color=C_TEXT)
        ax.set_xticks(xs)
        ax.set_xticklabels(["v%d" % x for x in xs])
        ax.set_title(title, fontsize=10, color=C_TEXT)
        ax.set_ylim(bottom=0)
        style_axes(ax)
    fig.suptitle(T(zh, "不平衡指标随补丁版本变化（越低越平衡；误差线 = 留出种子自助法 95% 区间）",
                   "Imbalance metrics by patch version (lower is better; bars = holdout bootstrap 95% CI)")
                 + (T(zh, "【演练】", " [dry run]") if dry else ""), fontsize=10.5, color=C_TEXT)
    fig.text(0.01, 0.01, T(zh, "数据：AI 虚拟玩家对局（非真人）", "Data: AI virtual players (not human)"), fontsize=8, color=C_TEXT2)
    fig.tight_layout(rect=(0, 0.04, 1, 0.93))
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "balance_versions%s.png" % ("_dryrun" if dry else ""))
    fig.savefig(path, dpi=150)
    plt.close(fig)
    return path


def plot_shares(evidence_path: str, out_dir: str, zh: bool) -> str:
    """四招能量占比改前/改后（每个学生档位一个小图 + 档位平均），灰带为目标区间。"""
    ev = read_json(resolve(evidence_path))
    band = ev["objective_config"]["share_band"]
    groups = [("overall", T(zh, "档位平均", "Tier average"))] + [(t["name"], t["name"]) for t in ev["eval"]["tiers"]]
    fig, axes = plt.subplots(1, len(groups), figsize=(3.2 * len(groups), 3.5), sharey=True)
    if len(groups) == 1:
        axes = [axes]
    w = 0.36
    for ax, (g, title) in zip(axes, groups):
        ax.axhspan(band[0] * 100, band[1] * 100, color=C_BAND, zorder=0)
        for j, p in enumerate(PATTERNS):
            name = ("overall.%s.energy_share" % p) if g == "overall" else ("tier.%s.%s.energy_share" % (g, p))
            r = metric_row(ev, name)
            for k, (val, c, col) in enumerate(((r["before"], r["before_ci95"], C_BEFORE), (r["after"], r["after_ci95"], C_AFTER))):
                x = j + (k - 0.5) * (w + 0.04)
                ax.bar(x, val * 100, width=w, color=col, zorder=2, edgecolor="white", linewidth=1)
                if c:
                    ax.errorbar(x, val * 100, yerr=[[max(0, (val - c[0]) * 100)], [max(0, (c[1] - val) * 100)]],
                                color=C_TEXT2, capsize=2.5, elinewidth=1, zorder=3)
        ax.set_xticks(range(len(PATTERNS)))
        ax.set_xticklabels([PATTERN_ZH[p] if zh else PATTERN_EN[p] for p in PATTERNS])
        ax.set_title(title, fontsize=10, color=C_TEXT)
        ax.set_ylim(0, 100)
        style_axes(ax)
    axes[0].set_ylabel(T(zh, "能量占比（%）", "Energy share (%)"), color=C_TEXT2)
    from matplotlib.patches import Patch
    handles = [Patch(color=C_BEFORE, label=T(zh, "改前 v%d" % ev["base_patch"]["version"], "Before v%d" % ev["base_patch"]["version"])),
               Patch(color=C_AFTER, label=T(zh, "改后 v%d" % ev["patch_version"], "After v%d" % ev["patch_version"])),
               Patch(color=C_BAND, label=T(zh, "目标区间 %d–%d%%" % (band[0] * 100, band[1] * 100),
                                           "Target %d-%d%%" % (band[0] * 100, band[1] * 100)))]
    fig.legend(handles=handles, loc="upper right", ncol=3, frameon=False, fontsize=9)
    fig.suptitle(T(zh, "四招能量占比前后对照", "Skill energy share before/after") +
                 (T(zh, "【演练】", " [dry run]") if ev.get("dryrun") else ""), x=0.01, ha="left", fontsize=10.5, color=C_TEXT)
    fig.text(0.01, 0.01, T(zh, "数据：AI 虚拟玩家对局（非真人）；误差线 = 留出种子自助法 95% 区间",
                           "Data: AI virtual players (not human); bars = holdout bootstrap 95% CI"), fontsize=8, color=C_TEXT2)
    fig.tight_layout(rect=(0, 0.04, 1, 0.9))
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "balance_shares_v%d%s.png" % (ev["patch_version"], "_dryrun" if ev.get("dryrun") else ""))
    fig.savefig(path, dpi=150)
    plt.close(fig)
    return path


def plot_search(run_dir: str, out_dir: str, zh: bool, tag: str = "") -> str:
    """CMA-ES：每个候选的目标值（灰点）与累计最好（线），虚线为基线。"""
    rows = list(csv.DictReader(open(os.path.join(resolve(run_dir), "log.csv"), encoding="utf-8")))
    base = [float(r["total"]) for r in rows if r["kind"] == "baseline"]
    cand = [r for r in rows if r["kind"] == "cma" and not r["error"]]
    fig, ax = plt.subplots(figsize=(6.4, 3.6))
    xs = list(range(1, len(cand) + 1))
    ys = [float(r["total"]) for r in cand]
    ax.scatter(xs, ys, s=12, color="#b5b5b5", zorder=2, label=T(zh, "候选", "Candidate"))
    best, cur = [], float("inf")
    for y in ys:
        cur = min(cur, y)
        best.append(cur)
    ax.plot(xs, best, color=C_BEFORE, linewidth=2, zorder=3, label=T(zh, "累计最好", "Best so far"))
    if base:
        ax.axhline(base[0], color=C_AFTER, linewidth=1.5, linestyle="--", zorder=1, label=T(zh, "基线（当前配置）", "Baseline"))
    ax.set_xlabel(T(zh, "评估次数", "Evaluations"), color=C_TEXT2)
    ax.set_ylabel(T(zh, "目标函数（搜索种子）", "Objective (search seeds)"), color=C_TEXT2)
    ax.legend(frameon=False, fontsize=9)
    ax.set_title(T(zh, "CMA-ES 搜索过程", "CMA-ES search") + tag, fontsize=10.5, color=C_TEXT, loc="left")
    style_axes(ax)
    fig.tight_layout()
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "balance_search%s.png" % ("_dryrun" if tag else ""))
    fig.savefig(path, dpi=150)
    plt.close(fig)
    return path


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="第二环图表")
    ap.add_argument("kind", choices=("versions", "shares", "search"))
    ap.add_argument("--evidence", nargs="*", default=[])
    ap.add_argument("--run")
    ap.add_argument("--out-dir", default=DEFAULT_OUT)
    ap.add_argument("--english", action="store_true", help="强制英文标签")
    ap.add_argument("--dryrun-tag", action="store_true", help="search 图标题与文件名标注演练")
    a = ap.parse_args(argv)
    utf8_stdout()
    zh = (not a.english) and setup_font()
    out = resolve(a.out_dir)
    if a.kind == "versions":
        if not a.evidence:
            ap.error("versions 需要 --evidence")
        p = plot_versions(a.evidence, out, zh)
    elif a.kind == "shares":
        if len(a.evidence) != 1:
            ap.error("shares 需要恰好一个 --evidence")
        p = plot_shares(a.evidence[0], out, zh)
    else:
        if not a.run:
            ap.error("search 需要 --run")
        p = plot_search(a.run, out, zh, T(zh, "【演练】", " [dry run]") if a.dryrun_tag else "")
    print(p)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
