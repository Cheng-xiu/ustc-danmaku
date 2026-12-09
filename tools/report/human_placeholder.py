"""真人数据图位（第 3 天试玩后再更新一次）。

输入：GET /api/admin/export 的 NDJSON（`--export`，默认 tools/insight/runs/human/export.ndjson，不存在即视为没有）。
按 isBot 把真人与 AI 虚拟玩家分开，绝不合并。

- 真人局数 n = 0：生成三张“暂无真人数据（n=0）”占位图；
- n > 0：human-skill-share.png 画真人四招能量占比（均值 ± 标准差），并与同一导出里的机器人局并排（若有），
  图题写“真人数据，n=…（k 名玩家）”；human-vs-ai.png 同一数据并排；human-persona.png 在 n < 30 时仍为“样本不足，不建模”
  （契约规定真人局数 < 30 不建真人模型，见 docs/final-sprint/insight.md §2.3），n ≥ 30 时提示用 tools/insight/cluster.py 出图。
结果与源文件 sha256 并入 docs/final-sprint/report/train-figures-manifest.json（scripts.human_placeholder）。

用法：.venv/Scripts/python.exe tools/report/human_placeholder.py [--export PATH] [--out-dir DIR]
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from report_common import (FIG_DIR, MANIFEST_PATH, REPO, SERIES, TEXT, TEXT_2, base_style, fig_record, merge_manifest,
                           rel, setup_cjk_font)

import matplotlib.pyplot as plt
from matplotlib.ticker import PercentFormatter

sys.path.insert(0, str(REPO))
from tools.insight.common import parse_ndjson  # noqa: E402
from tools.insight.features import build_rows, split_tables  # noqa: E402

SHARE_KEYS = [("ringShare", "桃李苑"), ("courseShare", "课表"), ("mineShare", "金矿"), ("showerShare", "淋浴")]
MIN_HUMAN_FOR_MODEL = 30


def placeholder(out: Path, title: str, body: str, headline: str = "暂无真人数据（n=0）") -> Path:
    fig, ax = plt.subplots(figsize=(7.6, 3.6))
    ax.set_axis_off()
    ax.text(0.5, 0.60, headline, ha="center", va="center", fontsize=20, color=TEXT_2, transform=ax.transAxes)
    ax.text(0.5, 0.36, body, ha="center", va="center", fontsize=9.6, color=TEXT_2, transform=ax.transAxes, linespacing=1.6)
    fig.suptitle(title, fontsize=12, x=0.02, ha="left", color=TEXT)
    fig.text(0.02, 0.02, "占位图：真人试玩后重跑 tools/report/human_placeholder.py --export <export.ndjson> 自动替换；"
                         "此前所有对局数据都是 AI 虚拟玩家。" if headline.endswith("n=0）") else
             "占位图：真人局数达到建模下限后重跑本脚本。", fontsize=7.8, color=TEXT_2)
    fig.savefig(out, dpi=150, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    print(f"已写出 {rel(out)}")
    return out


def mean_sd(rows, key):
    vals = [r["features"].get(key) for r in rows if isinstance(r["features"].get(key), (int, float))]
    if not vals:
        return None, None, 0
    m = sum(vals) / len(vals)
    sd = (sum((v - m) ** 2 for v in vals) / max(1, len(vals) - 1)) ** 0.5
    return m, sd, len(vals)


def share_fig(out: Path, human, bots, title_extra: str, name: str) -> Path:
    fig, ax = plt.subplots(figsize=(8.2, 4.4))
    groups = [("真人数据", human, SERIES[0])]
    if bots:
        groups.append(("AI 虚拟玩家（isBot）", bots, "#9e9e9e"))
    w = 0.8 / len(groups)
    for gi, (label, rows, color) in enumerate(groups):
        ms = [mean_sd(rows, k) for k, _ in SHARE_KEYS]
        xs = [i + (gi - (len(groups) - 1) / 2) * w for i in range(4)]
        ax.bar(xs, [m or 0 for m, _, _ in ms], w * 0.92, color=color, edgecolor="white", zorder=3,
               label=f"{label}（n={len(rows)} 局）")
        ax.errorbar(xs, [m or 0 for m, _, _ in ms], yerr=[s or 0 for _, s, _ in ms], fmt="none", ecolor="#333", capsize=3, zorder=4)
    ax.set_xticks(range(4))
    ax.set_xticklabels([zh for _, zh in SHARE_KEYS])
    ax.yaxis.set_major_formatter(PercentFormatter(1.0, decimals=0))
    ax.grid(axis="x", visible=False)
    ax.legend(fontsize=8.8)
    ax.set_ylabel("每局能量占比（均值 ± 标准差）")
    fig.suptitle(title_extra, fontsize=11.5, x=0.01, ha="left", color=TEXT)
    fig.text(0.01, 0.005, "来源：GET /api/admin/export → 服务器复算特征（tools/insight/features.py）。误差线是局间标准差，不是置信区间。",
             fontsize=7.8, color=TEXT_2)
    fig.tight_layout(rect=(0, 0.04, 1, 0.95))
    fig.savefig(out, dpi=150, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    print(f"已写出 {rel(out)}")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description="真人数据图位")
    ap.add_argument("--export", type=Path, default=REPO / "tools" / "insight" / "runs" / "human" / "export.ndjson")
    ap.add_argument("--out-dir", type=Path, default=FIG_DIR)
    ap.add_argument("--manifest", type=Path, default=MANIFEST_PATH)
    args = ap.parse_args()
    setup_cjk_font()
    base_style()
    args.out_dir.mkdir(parents=True, exist_ok=True)

    human, bots, players, src = [], [], 0, []
    if args.export.exists():
        rows = build_rows(parse_ndjson(args.export.read_text(encoding="utf-8")))
        t = split_tables(rows)
        human, bots = t["human"], t["bot"]
        players = len({r["playerId"] for r in human})
        src = [args.export]
    n = len(human)
    names = {"skill": "human-skill-share.png", "persona": "human-persona.png", "vs": "human-vs-ai.png"}
    figs = {}
    if n == 0:
        body = "还没有任何真人对局上传。\n本图位用于：真人四招占比、真人画像分布、真人与 AI 虚拟玩家对比。"
        figs[names["skill"]] = placeholder(args.out_dir / names["skill"], "真人四招能量占比 —— 真人数据，n=0", body)
        figs[names["persona"]] = placeholder(args.out_dir / names["persona"], "真人画像分布 —— 真人数据，n=0", body)
        figs[names["vs"]] = placeholder(args.out_dir / names["vs"], "真人 vs AI 虚拟玩家 —— 真人数据，n=0", body)
    else:
        figs[names["skill"]] = share_fig(args.out_dir / names["skill"], human, [],
                                         f"真人四招能量占比 —— 真人数据，n={n}（{players} 名玩家）", names["skill"])
        figs[names["vs"]] = share_fig(args.out_dir / names["vs"], human, bots,
                                      f"真人 vs AI 虚拟玩家 —— 真人数据，n={n}（{players} 名玩家）；机器人 n={len(bots)}", names["vs"])
        if n < MIN_HUMAN_FOR_MODEL:
            figs[names["persona"]] = placeholder(
                args.out_dir / names["persona"], f"真人画像分布 —— 真人数据，n={n}",
                f"真人局数 {n} < {MIN_HUMAN_FOR_MODEL}：样本不足，不建真人画像模型。",
                headline=f"样本不足（真人 n={n}）")
        else:
            figs[names["persona"]] = placeholder(
                args.out_dir / names["persona"], f"真人画像分布 —— 真人数据，n={n}",
                "真人局数已达建模下限：请用 tools/insight/cluster.py 对真人表聚类后出图。",
                headline=f"待聚类（真人 n={n}）")
    kind = "无真人数据（n=0），占位图" if n == 0 else f"真人数据，n={n}（{players} 名玩家）；机器人对照 n={len(bots)}"
    recs = {k: fig_record(v, "tools/report/human_placeholder.py", kind, src, human_runs=n, human_players=players,
                          bot_runs=len(bots), placeholder=(n == 0 or k == names["persona"] and n < MIN_HUMAN_FOR_MODEL))
            for k, v in figs.items()}
    section = {"export": rel(args.export) if args.export.exists() else None,
               "export_found": args.export.exists(), "human_runs": n, "human_players": players, "bot_runs": len(bots),
               "note": "n=0：三张占位图；第 3 天拿到真人导出后重跑本脚本。"}
    merge_manifest(args.manifest, "human_placeholder", section, recs)
    print(f"真人局数 n={n}，机器人局 {len(bots)}")


if __name__ == "__main__":
    main()
