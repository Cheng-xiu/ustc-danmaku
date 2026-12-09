"""第二环图表（AI 虚拟玩家对局）。

只读：
- tools/balance/runs/bal7/patch/evidence_v7.json、holdout.json（v7 留出 128 种子：改前 = v6 默认数值，改后 = 选定的 rank3）；
- tools/train/runs/boss-v7-diag/eval_diag.json（v7 补丁下脚本 Boss 与 NN Boss 的四招用法）；
- tools/balance/runs/adapt-main/round-*/summary.json（自适应迭代各轮；存在就画。仍在运行的运行目录只读，不写入）。
  某轮 summary.json 尚未生成但 converge.json 已有（评估步已完成、搜索未完成）时，以空心点单独标出。

输出 docs/final-sprint/figures/：
- balance-v7-before-after.png：四招能量占比、每百能量击倒（改前/改后，带 95% 区间）；
- balance-v7-nn-vs-script.png：v7 补丁下脚本 Boss 与 NN Boss 的能量占比（局限：均衡主要来自脚本 Boss）；
- balance-imbalance-by-version.png：失衡指数随版本（v6、v7 + adapt-main 各轮，脚本之后重跑即追加）。
并把源文件 sha256 并入 docs/final-sprint/report/train-figures-manifest.json（scripts.balance_figures）。

用法：.venv/Scripts/python.exe tools/report/balance_figures.py [--out-dir DIR] [--manifest PATH]
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from report_common import (FIG_DIR, MANIFEST_PATH, REPO, SERIES, TEXT, TEXT_2, base_style, fig_record, merge_manifest,
                           rel, setup_cjk_font, sha256_file, src_record)

import matplotlib.pyplot as plt
from matplotlib.ticker import PercentFormatter

DATA_NOTE = "AI 虚拟玩家对局，不是真人数据"
PATS = ["ring", "course", "mine", "shower"]
PAT_ZH = {"ring": "桃李苑", "course": "课表", "mine": "金矿", "shower": "淋浴"}
C_BEFORE, C_AFTER = "#9e9e9e", "#257de0"


def read_json(p: Path):
    return json.loads(p.read_text(encoding="utf-8"))


def save(fig, out_dir: Path, name: str) -> Path:
    p = out_dir / name
    fig.savefig(p, dpi=150, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    print(f"已写出 {rel(p)}（{p.stat().st_size} 字节）")
    return p


def footnote(fig, lines):
    fig.text(0.01, 0.005, "\n".join(lines), ha="left", va="bottom", fontsize=7.6, color=TEXT_2, linespacing=1.35)


# ---------------------------------------------------------------- v7 改前 / 改后

def fig_v7_before_after(ev: dict, out_dir: Path) -> Path:
    mets = {m["metric"]: m for m in ev["metrics"]}
    fig, axes = plt.subplots(1, 2, figsize=(12.2, 4.8))
    specs = [("energy_share", "四招能量占比（档位加权混合池）", True),
             ("kills_per_100_energy", "每百能量击倒", False)]
    for ax, (key, title, is_share) in zip(axes, specs):
        w = 0.36
        for j, (side, color, label) in enumerate([("before", C_BEFORE, "改前（v6 默认数值）"),
                                                  ("after", C_AFTER, "改后（v7 补丁）")]):
            ys, lo, hi = [], [], []
            for p in PATS:
                m = mets[f"overall.{p}.{key}"]
                v = m[side]
                ci = m[f"{side}_ci95"]
                ys.append(v)
                lo.append(v - ci[0])
                hi.append(ci[1] - v)
            xs = [i + (j - 0.5) * w for i in range(4)]
            ax.bar(xs, ys, w, color=color, label=label, edgecolor="white", linewidth=0.8, zorder=3)
            ax.errorbar(xs, ys, yerr=[lo, hi], fmt="none", ecolor="#333333", elinewidth=1.2, capsize=3, zorder=4)
            for x, y, h in zip(xs, ys, hi):
                ax.text(x, y + h + (0.008 if is_share else 0.03), f"{y:.1%}" if is_share else f"{y:.2f}", ha="center",
                        va="bottom", fontsize=8.4, color=TEXT)
        ax.set_xticks(range(4))
        ax.set_xticklabels([PAT_ZH[p] for p in PATS])
        ax.set_title(title, fontsize=10, loc="left")
        ax.grid(axis="x", visible=False)
        if is_share:
            ax.axhspan(0.15, 0.40, color="#00b894", alpha=0.10, zorder=1)
            ax.text(3.45, 0.395, "目标带 15%–40%", ha="right", va="top", fontsize=8, color="#007a63")
            ax.yaxis.set_major_formatter(PercentFormatter(1.0, decimals=0))
        else:
            ax.set_ylim(bottom=0)
    axes[0].legend(loc="upper left", fontsize=8.8)
    fig.suptitle("补丁 v7 前后：四招能量占比与每百能量击倒 —— AI 虚拟玩家对局（留出 128 种子，误差线 = 95% 自助法区间）",
                 fontsize=11.5, x=0.01, ha="left", color=TEXT)
    fig.tight_layout(rect=(0, 0.09, 1, 0.95))
    n_bosses = " + ".join(f"{b['name']} {b['weight']:g}" for b in ev["eval"]["bosses"])
    n_tiers = " + ".join(f"{t['name']} {t['weight']:g}" for t in ev["eval"]["tiers"])
    footnote(fig, [DATA_NOTE + f"。混合池：Boss（{n_bosses}；nn_boss = boss-b1 第 7630 次）× 学生档（{n_tiers}），"
                   "960×720、强化开、3 分钟截断；种子 3900001–3900128，按种子成对自助法 1000 次。",
                   "注意：NN Boss 对 t2/t4 的有效不同局数很低（v7 下 36 与 16 / 128），区间偏窄；改前的 NN Boss 未在 v7 下重新适应（见 nn-vs-script 图）。",
                   "来源：tools/balance/runs/bal7/patch/evidence_v7.json（metrics 的 before/after 与 *_ci95）。"])
    return save(fig, out_dir, "balance-v7-before-after.png")


# ---------------------------------------------------------------- NN Boss 与脚本 Boss

def fig_nn_vs_script(diag: dict, out_dir: Path):
    bosses = [("script", "脚本 script"), ("skilled", "脚本 skilled"), ("casual", "脚本 casual"),
              ("b2", "NN b2"), ("fresh", "NN fresh"), ("explore", "NN explore")]
    combos = [("deploy", "t2"), ("deploy", "t4"), ("rand0.25", "t2"), ("rand0.25", "t4")]
    mode_zh = {"deploy": "部署路径（确定性）", "rand0.25": "训练环境路径·参数随机化 0.25"}
    fig, axes = plt.subplots(2, 2, figsize=(12.4, 6.6), sharex=True)
    distinct = {}
    for ax, (mode, tier) in zip(axes.flat, combos):
        for i, (key, _) in enumerate(bosses):
            cell = diag["cells"][key][mode][tier]
            left = 0.0
            for k, p in enumerate(PATS):
                v = cell["energy_share"][p]
                ax.barh(len(bosses) - 1 - i, v, left=left, color=SERIES[k], edgecolor="white", linewidth=0.8,
                        label=PAT_ZH[p] if i == 0 else None, zorder=3)
                if v >= 0.07:
                    ax.text(left + v / 2, len(bosses) - 1 - i, f"{v:.0%}", ha="center", va="center", fontsize=8,
                            color="white" if k in (0, 2, 4) else TEXT, zorder=5)
                left += v
            distinct[f"{mode}/{tier}/{key}"] = cell["distinct_games"]
        ax.set_yticks(range(len(bosses)))
        ax.set_yticklabels([b[1] for b in reversed(bosses)], fontsize=9)
        ax.set_xlim(0, 1)
        ax.xaxis.set_major_formatter(PercentFormatter(1.0, decimals=0))
        ax.set_title(f"学生 {tier} · {mode_zh[mode]}", fontsize=9.6, loc="left")
        ax.grid(axis="y", visible=False)
    handles, labels = axes[0, 0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="upper center", bbox_to_anchor=(0.5, 0.955), ncol=4, fontsize=9)
    for ax in axes[1]:
        ax.set_xlabel("能量占比")
    fig.suptitle("补丁 v7 下：脚本 Boss 与 NN Boss 的四招能量占比 —— AI 虚拟玩家对局", fontsize=12.5, x=0.01,
                 ha="left", color=TEXT)
    fig.tight_layout(rect=(0, 0.075, 1, 0.92))
    footnote(fig, [DATA_NOTE + "。种子 2000001–2000064（每格 64 局），v7 补丁，960×720、强化开、3 分钟截断；NN Boss 桃李苑与金矿全部为 0。",
                   "脚本 Boss 的占比也并不均衡（rand0.25 下金矿占 59%–86%）；deploy 口径对 NN 对 NN 有效不同局仅 15–25，主要看 rand0.25。",
                   "来源：tools/train/runs/boss-v7-diag/eval_diag.json（cells.*.energy_share）。"])
    return save(fig, out_dir, "balance-v7-nn-vs-script.png"), distinct


# ---------------------------------------------------------------- 失衡指数随版本

def read_adapt_rounds(adapt_dir: Path):
    """返回 [{round, version, nn, pool, boss_source, state, files}]；只读，不写入运行目录。"""
    out = []
    for rd in sorted(adapt_dir.glob("round-*")):
        if not rd.is_dir():
            continue
        k = int(rd.name.split("-")[1])
        summary, conv = rd / "summary.json", rd / "converge.json"
        if summary.exists():
            s = read_json(summary)
            out.append({"round": k, "version": s["patch_in"]["version"], "nn": s["eval"]["imbalance_nn"],
                        "pool": s["eval"]["imbalance_pool"], "state": "summary",
                        "boss": (s.get("boss") or {}).get("source"), "files": [summary]})
        elif conv.exists():
            c = read_json(conv)
            pin = rd / "patch_in.json"
            ver = read_json(pin).get("version") if pin.exists() else None
            adapt = rd / "adapt.json"
            src = read_json(adapt).get("source") if adapt.exists() else None
            out.append({"round": k, "version": ver, "nn": c["imbalance_nn"], "pool": c["imbalance_pool"],
                        "state": "converge_only", "boss": src, "files": [conv] + ([pin] if pin.exists() else [])})
    return out


def fig_imbalance(ev: dict, adapt: list[dict], out_dir: Path) -> Path:
    mets = {m["metric"]: m for m in ev["metrics"]}
    m = mets["objective.share"]
    fig, ax = plt.subplots(figsize=(8.6, 5.0))
    xs = [0, 1]
    ys = [m["before"], m["after"]]
    err = [[ys[0] - m["before_ci95"][0], ys[1] - m["after_ci95"][0]], [m["before_ci95"][1] - ys[0], m["after_ci95"][1] - ys[1]]]
    ax.errorbar(xs, ys, yerr=err, fmt="-o", color=C_AFTER, lw=2.2, capsize=4, label="混合 Boss 池（bal7 留出 128 种子，95% 区间）")
    for x, y in zip(xs, ys):
        ax.annotate(f"{y:.3f}", (x, y), textcoords="offset points", xytext=(10, 6), fontsize=9, color=TEXT)
    labels = ["v6\n（默认数值）", "v7\n（教学改革第 1 版）"]
    pos = 2.0
    for a in adapt:
        hollow = a["state"] != "summary"
        mk = dict(marker="o", ms=7, mfc="white" if hollow else SERIES[2], mec=SERIES[2], mew=1.6)
        ax.plot([pos], [a["pool"]], ls="none", color=SERIES[2], **mk,
                label="自适应迭代混合池（adapt-main）" if a is adapt[0] else None)
        mk2 = dict(marker="s", ms=7, mfc="white" if hollow else SERIES[1], mec=SERIES[1], mew=1.6)
        ax.plot([pos], [a["nn"]], ls="none", color=SERIES[1], **mk2,
                label="自适应迭代 NN Boss 单独（adapt-main）" if a is adapt[0] else None)
        ax.annotate(f"{a['pool']:.3f}", (pos, a["pool"]), textcoords="offset points", xytext=(10, -12), fontsize=8.6, color=TEXT)
        ax.annotate(f"{a['nn']:.3f}", (pos, a["nn"]), textcoords="offset points", xytext=(10, 6), fontsize=8.6, color=TEXT)
        labels.append(f"第 {a['round']} 轮\n（P_{a['round']}=v{a['version']}"
                      f"{'，仅评估步' if hollow else ''}）")
        pos += 1
    ax.set_xticks(list(range(len(labels))))
    ax.set_xticklabels(labels, fontsize=8.6)
    ax.set_xlim(-0.4, max(pos - 0.4, 2.6))
    ax.set_ylim(0, max(0.85, 1.1 * max([a["nn"] for a in adapt] + [0])))
    ax.set_ylabel("失衡指数（四招占比偏离 15%–40% 的距离，越小越好）")
    ax.legend(loc="upper left", fontsize=8.4, bbox_to_anchor=(0.0, 0.98))
    ax.grid(axis="x", visible=False)
    fig.suptitle("失衡指数随版本 —— AI 虚拟玩家对局", fontsize=12.5, x=0.01, ha="left", color=TEXT)
    fig.tight_layout(rect=(0, 0.12, 1, 0.96))
    n_done = sum(1 for a in adapt if a["state"] == "summary")
    note = (f"自适应迭代：已有 {n_done} 轮完整结果，{len(adapt) - n_done} 轮仅评估步（空心点）。"
            if adapt else "自适应迭代 adapt-main 尚无可画的轮次（运行中，结果待补）。")
    footnote(fig, [DATA_NOTE + "。失衡指数 = 能量占比与次数占比各占一半，偏离 15%–40% 目标带的距离，按档位权重平均。",
                   "同一指标（objective.share）；v6→v7 点来自 bal7 留出（NN Boss = boss-b1）；adapt-main 各轮用该轮适应后的 NN Boss（第 1 轮 = boss-b2）、"
                   "另一组种子（4100001 起 64 局 + 环境随机化 32 局），Boss 池与种子不同，只能看量级，不是严格同条件对照。",
                   note + " 来源：bal7 evidence_v7.json；tools/balance/runs/adapt-main/round-*/summary.json（或 converge.json）。"])
    return save(fig, out_dir, "balance-imbalance-by-version.png")


# ---------------------------------------------------------------- 主流程

def main() -> None:
    ap = argparse.ArgumentParser(description="第二环图表（AI 虚拟玩家对局）")
    ap.add_argument("--out-dir", type=Path, default=FIG_DIR)
    ap.add_argument("--manifest", type=Path, default=MANIFEST_PATH)
    ap.add_argument("--bal7", type=Path, default=REPO / "tools" / "balance" / "runs" / "bal7")
    ap.add_argument("--diag", type=Path, default=REPO / "tools" / "train" / "runs" / "boss-v7-diag" / "eval_diag.json")
    ap.add_argument("--adapt", type=Path, default=REPO / "tools" / "balance" / "runs" / "adapt-main")
    args = ap.parse_args()

    font = setup_cjk_font()
    base_style()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    evidence = args.bal7 / "patch" / "evidence_v7.json"
    holdout = args.bal7 / "holdout.json"
    for p in (evidence, holdout, args.diag):
        if not p.exists():
            raise SystemExit(f"缺少源文件：{rel(p)}")
    ev = read_json(evidence)
    diag = read_json(args.diag)
    adapt = read_adapt_rounds(args.adapt) if args.adapt.exists() else []

    figs, kind = {}, "AI 虚拟玩家对局（danmaku_eval / 训练环境），不是真人数据"
    figs["balance-v7-before-after.png"] = fig_v7_before_after(ev, args.out_dir)
    p, distinct = fig_nn_vs_script(diag, args.out_dir)
    figs["balance-v7-nn-vs-script.png"] = p
    figs["balance-imbalance-by-version.png"] = fig_imbalance(ev, adapt, args.out_dir)

    adapt_files = sorted({f for a in adapt for f in a["files"]})
    srcs = {
        "balance-v7-before-after.png": [evidence, holdout],
        "balance-v7-nn-vs-script.png": [args.diag],
        "balance-imbalance-by-version.png": [evidence] + adapt_files,
    }
    recs = {k: fig_record(figs[k], "tools/report/balance_figures.py", kind, srcs[k]) for k in figs}
    section = {
        "font": font,
        "adapt_main_rounds_plotted": [{"round": a["round"], "patch_in_version": a["version"], "state": a["state"],
                                        "imbalance_nn": round(a["nn"], 4), "imbalance_pool": round(a["pool"], 4),
                                        "boss_source": a["boss"]} for a in adapt],
        "adapt_main_note": ("adapt-main 仍在运行时只读其 round-*/summary.json 与 converge.json；重跑本脚本即追加新轮次。"),
        "v7_objective_share": {"v6": ev["objective_before"]["share"], "v7": ev["objective_after"]["share"]},
        "nn_vs_script_distinct_games": distinct,
    }
    merge_manifest(args.manifest, "balance_figures", section, recs)
    print(f"adapt-main 已画轮次：{[(a['round'], a['state'], round(a['pool'], 4), round(a['nn'], 4)) for a in adapt]}")


if __name__ == "__main__":
    main()
