"""训练曲线（AI 虚拟玩家对局）。

只读 tools/train/runs/ 下的日志与评估文件，绝不写入运行目录：
- student-s1/log.csv、student-s2/log.csv：PPO 训练端回报与内置留出评估回报；
- student-s1/eval_checkpoints.json + student-s2/eval_presets.csv：按 Boss 强度预设的留出评估
  （训练环境路径，世界种子 2000001–2000064，默认配置、强化开、2 分钟截断）；
- boss-b1/log.csv：Boss 阶段一的击倒与四招占比（训练仍在进行时读当前已有部分，可重跑）；
- boss-b2、boss-v7-fresh、boss-v7-explore 的 log.csv：v7 补丁下的 Boss 续训 / 从零 / 加大熵探索，
  画四招“每局接受次数”随更新次数的变化，突出 fresh 在第 40 次更新左右放弃桃李苑与金矿。

输出 docs/final-sprint/figures/train-*.png，并把每张图用到的源文件 sha256、行数与快照的最后更新号
并入 docs/final-sprint/report/train-figures-manifest.json（与其它出图脚本共用，按脚本名分段，互不覆盖）。

用法：.venv/Scripts/python.exe tools/report/training_curves.py [--runs DIR] [--out-dir DIR] [--manifest PATH]
"""
from __future__ import annotations

import argparse
import csv
import json
import math
from datetime import datetime, timezone
from pathlib import Path

from report_common import (FIG_DIR, MANIFEST_PATH, REPO, SERIES, TEXT, TEXT_2, base_style, fig_record,
                           merge_manifest, rel, setup_cjk_font, sha256_file)

import matplotlib.pyplot as plt
from matplotlib.ticker import FuncFormatter, PercentFormatter

DATA_NOTE = "AI 虚拟玩家对局（学生策略 / Boss 策略 / 脚本 Boss），不是真人数据"
PRESETS = ["novice", "casual", "skilled", "script"]
PRESET_LABEL = {"novice": "novice 新手 Boss", "casual": "casual 休闲 Boss",
                "skilled": "skilled 熟练 Boss", "script": "script 原脚本 Boss"}
SKILLS = ["ring", "course", "mine", "shower"]
SKILL_LABEL = {"ring": "桃李苑", "course": "课表", "mine": "金矿", "shower": "淋浴"}
TICKS_PER_MIN = 3600.0


# ---------------------------------------------------------------- 读数据（只读）

def read_log(path: Path) -> tuple[list[dict], dict]:
    """读 PPO log.csv；跳过字段数不对的行（训练进行中最后一行可能只写了一半）。"""
    rows, skipped = [], 0
    with open(path, newline="", encoding="utf-8") as fh:
        reader = csv.reader(fh)
        header = next(reader)
        for rec in reader:
            if len(rec) != len(header):
                skipped += 1
                continue
            row = {}
            for k, v in zip(header, rec):
                if v == "":
                    row[k] = None
                else:
                    try:
                        row[k] = float(v)
                    except ValueError:
                        row[k] = v
            if row.get("update") is None or row.get("env_steps") is None:
                skipped += 1
                continue
            rows.append(row)
    return rows, {"rows": len(rows), "skipped_rows": skipped,
                  "last_update": int(rows[-1]["update"]) if rows else None,
                  "last_env_steps": int(rows[-1]["env_steps"]) if rows else None}


def read_presets_csv(path: Path) -> list[dict]:
    with open(path, newline="", encoding="utf-8") as fh:
        out = []
        for r in csv.DictReader(fh):
            try:
                out.append({k: (float(v) if k != "model" else v) for k, v in r.items()})
            except (TypeError, ValueError):
                continue
    return sorted(out, key=lambda r: r["update"])


def smooth(xs: list[float], ys: list[float], win: int) -> tuple[list[float], list[float]]:
    """尾随窗口均值（窗口不足时用已有部分）。"""
    out, acc, buf = [], 0.0, []
    for y in ys:
        buf.append(y)
        acc += y
        if len(buf) > win:
            acc -= buf.pop(0)
        out.append(acc / len(buf))
    return xs, out


def col(rows, key):
    pts = [(r["env_steps"], r[key]) for r in rows if isinstance(r.get(key), float)]
    return [p[0] for p in pts], [p[1] for p in pts]


# ---------------------------------------------------------------- 画图辅助

def millions(ax):
    ax.xaxis.set_major_formatter(FuncFormatter(lambda v, _: f"{v / 1e6:.0f}"))
    ax.set_xlabel("环境步（百万）", color=TEXT)


def footnote(fig, lines: list[str]):
    fig.text(0.01, 0.005, "\n".join(lines), ha="left", va="bottom", fontsize=7.6, color=TEXT_2,
             linespacing=1.35)


def done_text(meta: dict) -> str:
    """b1 计划 1000M 环境步：达到即“训练已结束”，否则注明快照。"""
    return "计划 1000M，训练已结束" if meta["last_env_steps"] >= 1_000_000_000 else "计划 1000M，训练中快照"


def end_label(ax, x, y, text, color, dy=0.0):
    ax.annotate(text, (x, y), xytext=(6, dy), textcoords="offset points", ha="left", va="center",
                fontsize=8.5, color=TEXT)
    ax.plot([x], [y], marker="o", ms=4.5, color=color, mec="white", mew=1.2, zorder=5)


def save(fig, out_dir: Path, name: str) -> Path:
    p = out_dir / name
    fig.savefig(p, dpi=150, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    print(f"已写出 {rel(p)}（{p.stat().st_size} 字节）")
    return p


# ---------------------------------------------------------------- 学生

def fig_student_return(s1, s2, s2_init_steps, out_dir):
    fig, axes = plt.subplots(1, 2, figsize=(12.5, 4.6), sharey=False)
    for ax, (rows, title, note) in zip(axes, [
        (s1, "学生阶段一（student-s1）", "对手：原脚本 Boss；奖励：默认权重"),
        (s2, "学生阶段二（student-s2，从阶段一第 1960 次更新热启动）",
         "对手：脚本 Boss 预设混合；奖励：加接近塑形、命中权重 2.0"),
    ]):
        x, y = col(rows, "mean_return")
        xs, ys = smooth(x, y, 20)
        ax.plot(xs, ys, color=SERIES[0], lw=1.6, alpha=0.9, label="训练端回报（采样策略，20 次更新滑动均值）")
        ex, ey = col(rows, "eval_return")
        ax.plot(ex, ey, color=SERIES[1], lw=2, marker="o", ms=3.2, label="内置留出评估回报（64 局，argmax）")
        ax.set_title(f"{title}\n{note}", fontsize=9.8, loc="left", linespacing=1.5)
        ax.set_ylabel("每局回报")
        millions(ax)
        if ex:
            end_label(ax, ex[-1], ey[-1], f"{ey[-1]:.2f}", SERIES[1])
    axes[0].legend(loc="lower right", fontsize=8.2)
    fig.suptitle("学生训练回报 —— AI 虚拟玩家对局", fontsize=13, x=0.01, ha="left", color=TEXT)
    fig.tight_layout(rect=(0, 0.07, 1, 0.97))
    footnote(fig, [DATA_NOTE + "。两个阶段奖励定义不同，回报数值不能跨阶段比较；阶段二横轴从 0 起。",
                   "来源：tools/train/runs/student-s1/log.csv、tools/train/runs/student-s2/log.csv（mean_return、eval_return 列）。"])
    return save(fig, out_dir, "train-student-return.png")


def preset_series(s1_ckpt: dict, s2_rows: list[dict], s2_init_steps: float, key_s1: str, key_s2: str,
                  s2_steps: dict[int, float]):
    """返回 {preset: (xs, ys)}；阶段二横轴 = 热启动源步数 + 阶段二自身步数（取自 student-s2/log.csv，不写死每次更新步数）。"""
    out = {}
    ck = sorted(s1_ckpt["checkpoints"].values(), key=lambda c: c["update"])
    for p in PRESETS:
        xs = [c["env_steps"] for c in ck]
        ys = [c["presets"][p][key_s1] for c in ck]
        for r in s2_rows:
            up = int(r["update"])
            if up not in s2_steps:
                raise SystemExit(f"student-s2/eval_presets.csv 第 {up} 次更新在 log.csv 里找不到对应环境步")
            xs.append(s2_init_steps + s2_steps[up])
            ys.append(r[f"{p}_{key_s2}"])
        out[p] = (xs, ys)
    return out


def fig_student_presets(series, s2_init_steps, ylabel, title, fname, out_dir, note_extra, fmt="{:.1f}"):
    fig, ax = plt.subplots(figsize=(11.5, 5.2))
    ends = []
    for i, p in enumerate(PRESETS):
        xs, ys = series[p]
        ax.plot(xs, ys, color=SERIES[i], lw=2, marker="o", ms=3, label=PRESET_LABEL[p])
        ax.plot([xs[-1]], [ys[-1]], marker="o", ms=4.5, color=SERIES[i], mec="white", mew=1.2, zorder=5)
        ends.append([ys[-1], xs[-1], f"{PRESET_LABEL[p].split()[0]} {fmt.format(ys[-1])}"])
    # 末端标签防重叠：按 y 排序后保持最小间距
    lo, hi = ax.get_ylim()
    gap = 0.055 * (hi - lo)
    ends.sort()
    for k in range(1, len(ends)):
        ends[k][0] = max(ends[k][0], ends[k - 1][0] + gap)
    for y, x, text in ends:
        ax.annotate(text, (x, y), xytext=(8, 0), textcoords="offset points", ha="left", va="center",
                    fontsize=8.5, color=TEXT)
    ax.axvline(s2_init_steps, color="#9e9e9e", lw=1.2, ls=(0, (4, 3)))
    trans = ax.get_xaxis_transform()  # x 用数据坐标，y 用轴坐标：标注放在绘图区上沿之外，不压线
    ax.text(s2_init_steps, 1.01, "阶段二开始 →（热启动自阶段一第 1960 次更新）", transform=trans, fontsize=8.4,
            color=TEXT_2, va="bottom", ha="left")
    ax.text(0.0, 1.01, "阶段一：5 个检查点", transform=ax.transAxes, fontsize=8.4, color=TEXT_2, va="bottom")
    ax.set_ylabel(ylabel)
    millions(ax)
    ax.set_xlim(right=ax.get_xlim()[1] * 1.08)
    ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.13), ncol=4, fontsize=8.6)
    fig.suptitle(f"{title} —— AI 虚拟玩家对局", fontsize=13, x=0.01, ha="left", color=TEXT)
    fig.tight_layout(rect=(0, 0.07, 1, 0.97))
    footnote(fig, [DATA_NOTE + "。" + note_extra,
                   "评估：训练环境路径，世界种子 2000001–2000064（每点 64 局），默认配置、强化开、2 分钟截断；"
                   "阶段一来自 tools/train/runs/student-s1/eval_checkpoints.json，阶段二来自 tools/train/runs/student-s2/eval_presets.csv。"])
    return save(fig, out_dir, fname)


# ---------------------------------------------------------------- Boss

def fig_boss_kills(b1, meta, out_dir):
    fig, ax = plt.subplots(figsize=(11.5, 4.9))
    tx = [r["env_steps"] for r in b1 if r.get("train_ticks")]
    ty = [r["train_kills"] / r["train_ticks"] * TICKS_PER_MIN for r in b1 if r.get("train_ticks")]
    xs, ys = smooth(tx, ty, 20)
    ax.plot(xs, ys, color=SERIES[0], lw=1.6, label="训练端：对混合学生池（脚本 + 阶段一 4 个检查点），20 次更新滑动均值")
    ev = [r for r in b1 if isinstance(r.get("eval_ticks"), float) and r["eval_ticks"] > 0]
    ex = [r["env_steps"] for r in ev]
    ey = [r["eval_kills"] / r["eval_ticks"] * TICKS_PER_MIN for r in ev]
    ax.plot(ex, ey, color=SERIES[1], lw=2, marker="o", ms=3, label="内置留出评估：对核心脚本学生（64 局，argmax）")
    if ys:
        end_label(ax, xs[-1], ys[-1], f"{ys[-1]:.1f}", SERIES[0])
    if ey:
        end_label(ax, ex[-1], ey[-1], f"{ey[-1]:.1f}", SERIES[1])
    ax.set_ylabel("Boss 每分钟击倒")
    millions(ax)
    ax.legend(loc="lower right", fontsize=8.4)
    snap = f"第 {meta['last_update']} 次更新，{meta['last_env_steps'] / 1e6:.1f}M 环境步（{done_text(meta)}）"
    fig.suptitle("Boss 阶段一击倒 —— AI 虚拟玩家对局", fontsize=13, x=0.01, ha="left", color=TEXT)
    ax.set_title(snap, fontsize=9, loc="left", color=TEXT_2)
    fig.tight_layout(rect=(0, 0.07, 1, 0.97))
    footnote(fig, [DATA_NOTE + "。每分钟击倒 = 每局击倒 ÷ 局长（tick）× 3600。两条线对手不同，不能直接比较高低。",
                   "来源：tools/train/runs/boss-b1/log.csv（train_kills/train_ticks、eval_kills/eval_ticks 列）。"])
    return save(fig, out_dir, "train-boss-kills.png")


def shares(rows, prefix):
    xs, data = [], {s: [] for s in SKILLS}
    for r in rows:
        vals = [r.get(f"{prefix}_use_{s}") for s in SKILLS]
        if any(not isinstance(v, float) for v in vals):
            continue
        tot = sum(vals)
        if tot <= 0:
            continue
        xs.append(r["env_steps"])
        for s, v in zip(SKILLS, vals):
            data[s].append(v / tot)
    return xs, data


def fig_boss_skills(b1, meta, out_dir):
    fig, axes = plt.subplots(1, 2, figsize=(13, 4.9), sharey=True)
    cfg = [("train", "训练端：采样策略，对混合学生池（20 次更新滑动均值）", 20),
           ("eval", "内置留出评估：argmax，对核心脚本学生", 1)]
    last = {}
    for ax, (prefix, title, win) in zip(axes, cfg):
        xs, data = shares(b1, prefix)
        if win > 1:
            data = {s: smooth(xs, v, win)[1] for s, v in data.items()}
        ax.stackplot(xs, *[data[s] for s in SKILLS], colors=SERIES[:4], labels=[SKILL_LABEL[s] for s in SKILLS],
                     edgecolor="white", linewidth=0.6, alpha=0.92)
        ax.set_title(title, fontsize=9.6, loc="left")
        ax.set_ylim(0, 1)
        ax.yaxis.set_major_formatter(PercentFormatter(1.0))
        millions(ax)
        ax.grid(axis="x")
        if xs:
            last[prefix] = {SKILL_LABEL[s]: round(data[s][-1], 3) for s in SKILLS}
            # 直接标注最后时刻占比 >= 5% 的招式
            cum = 0.0
            for s in SKILLS:
                v = data[s][-1]
                if v >= 0.05:
                    ax.text(xs[-1], cum + v / 2, f" {SKILL_LABEL[s]} {v:.0%}", fontsize=8.5, color=TEXT,
                            va="center", ha="left")
                cum += v
            ax.set_xlim(xs[0], xs[-1] * 1.13)
    axes[0].set_ylabel("四招接受次数占比")
    axes[1].legend(loc="upper center", bbox_to_anchor=(-0.05, -0.14), ncol=4, fontsize=8.8)
    fig.suptitle("Boss 阶段一四招使用占比 —— AI 虚拟玩家对局", fontsize=13, x=0.01, ha="left", color=TEXT)
    fig.text(0.01, 0.905, f"第 {meta['last_update']} 次更新，{meta['last_env_steps'] / 1e6:.1f}M 环境步（{done_text(meta)}）",
             fontsize=9, color=TEXT_2)
    fig.tight_layout(rect=(0, 0.08, 1, 0.89))
    footnote(fig, [DATA_NOTE + "。占比按被核心接受的出招次数计算（不是能量占比）；没有用 b_use 奖励或强制轮换干预选招。",
                   "来源：tools/train/runs/boss-b1/log.csv（train_use_*、eval_use_* 列）。"])
    return save(fig, out_dir, "train-boss-skill-share.png"), last


# ---------------------------------------------------------------- Boss 在 v7 下的续训与探索诊断

V7_RUNS = [
    ("boss-b1", "b1 阶段一（v6 默认数值，1000M 步）", "无补丁；训练种子 11"),
    ("boss-b2", "b2：从 b1 热启动，v7 补丁下续训（300M 步）", "熵 0.01→0.003；训练种子 21"),
    ("boss-v7-fresh", "v7-fresh：v7 补丁下从零训练（150M 步）", "熵 0.01→0.003；训练种子 31"),
    ("boss-v7-explore", "v7-explore：从 b2 热启动，熵加大（150M 步）", "熵 0.03→0.005；训练种子 41"),
]


def counts_series(rows):
    """每次更新的四招每局接受次数（train_use_*：采样策略，对对手联赛，每局平均）。"""
    ups, data = [], {s: [] for s in SKILLS}
    for r in rows:
        vals = [r.get(f"train_use_{s}") for s in SKILLS]
        if any(not isinstance(v, float) for v in vals):
            continue
        ups.append(int(r["update"]))
        for s, v in zip(SKILLS, vals):
            data[s].append(v)
    return ups, data


def sustained_below(ups, vals, thr):
    """第一个更新号 u：自 u 起（含）此后每次更新的值都 < thr；从未满足返回 None。"""
    last_bad = None
    for u, v in zip(ups, vals):
        if v >= thr:
            last_bad = u
    if last_bad is None:
        return ups[0] if ups else None
    nxt = [u for u in ups if u > last_bad]
    return nxt[0] if nxt else None


def trailing_below(ups, vals, thr, win=10):
    """第一个更新号 u：以 u 结尾的 win 次更新均值 < thr（窗口不足时不判）。"""
    for i in range(win - 1, len(vals)):
        if sum(vals[i - win + 1:i + 1]) / win < thr:
            return ups[i]
    return None


def fig_boss_v7_counts(logs: dict, out_dir):
    fig, axes = plt.subplots(2, 2, figsize=(12.6, 7.4), sharey=True)
    for ax, (key, title, note) in zip(axes.flat, V7_RUNS):
        ups, data = counts_series(logs[key])
        for i, sk in enumerate(SKILLS):
            xs, ys = smooth(ups, data[sk], 20)
            ax.plot(xs, ys, color=SERIES[i], lw=1.8, label=SKILL_LABEL[sk])
        ax.set_title(f"{title}\n{note}", fontsize=9.2, loc="left", linespacing=1.5)
        ax.set_xlabel("更新次数（本次训练内计数）", color=TEXT)
        last = {sk: data[sk][-1] for sk in SKILLS}
        ax.text(0.98, 0.5, "末次更新（每局接受次数）\n" + "  ".join(f"{SKILL_LABEL[s]} {last[s]:.1f}" for s in SKILLS),
                transform=ax.transAxes, ha="right", va="center", fontsize=7.8, color=TEXT_2)
    for ax in axes[:, 0]:
        ax.set_ylabel("四招每局接受次数（20 次更新滑动均值）")
    axes[0, 0].legend(loc="upper right", fontsize=8.4, ncol=2)
    fig.suptitle("Boss 四招每局接受次数：v6 与 v7 补丁下的 b1 / b2 / fresh / explore —— AI 虚拟玩家对局",
                 fontsize=12.5, x=0.01, ha="left", color=TEXT)
    fig.tight_layout(rect=(0, 0.075, 1, 0.965))
    footnote(fig, [DATA_NOTE + "。每局接受次数 = 被核心接受的出招次数 ÷ 局数；未用 b_use 奖励，也未强制轮换选招。",
                   "来源：tools/train/runs/{boss-b1,boss-b2,boss-v7-fresh,boss-v7-explore}/log.csv 的 train_use_* 列（采样策略，对各自对手联赛）。"
                   "三组 v7 训练各一次运行，没有训练方差。"])
    return save(fig, out_dir, "train-boss-v7-skill-counts.png")


def fig_boss_fresh_zoom(fresh_rows, out_dir, zoom=100):
    ups, data = counts_series(fresh_rows)
    n = sum(1 for u in ups if u <= zoom)
    fig, ax = plt.subplots(figsize=(11.2, 5.0))
    for i, sk in enumerate(SKILLS):
        ax.plot(ups[:n], data[sk][:n], color=SERIES[i], lw=0.9, alpha=0.35)
        xs, ys = smooth(ups[:n], data[sk][:n], 5)
        ax.plot(xs, ys, color=SERIES[i], lw=2.2, label=f"{SKILL_LABEL[sk]}（5 次更新滑动均值；淡线 = 每次更新）")
    marks = {}
    for sk in ("ring", "mine"):
        marks[sk] = {"sustained_below_0.2": sustained_below(ups, data[sk], 0.2),
                     "trailing10_mean_below_0.1": trailing_below(ups, data[sk], 0.1)}
    u_ring, u_mine = marks["ring"]["sustained_below_0.2"], marks["mine"]["sustained_below_0.2"]
    if u_ring and u_mine:
        x0 = min(u_ring, u_mine)
        ax.axvline(x0, color="#9e9e9e", lw=1.2, ls=(0, (4, 3)))
        ymax = ax.get_ylim()[1]
        ax.annotate(f"第 {u_ring} / {u_mine} 次更新起\n桃李苑 / 金矿此后每次更新都 < 0.2 次/局",
                    (x0, ymax * 0.62), xytext=(x0 + 6, ymax * 0.70), fontsize=9, color=TEXT,
                    arrowprops=dict(arrowstyle="->", color="#757575"))
    ax.set_xlim(0, zoom)
    ax.set_xlabel("更新次数（v7-fresh，从零训练）")
    ax.set_ylabel("四招每局接受次数")
    ax.legend(loc="upper left", fontsize=8.2)
    fig.suptitle("v7-fresh 前 100 次更新：第 40 次左右放弃桃李苑与金矿 —— AI 虚拟玩家对局", fontsize=12.5, x=0.01,
                 ha="left", color=TEXT)
    fig.tight_layout(rect=(0, 0.075, 1, 0.97))
    footnote(fig, [DATA_NOTE + "。放弃时策略仍很差，不能据此说两招“不值得”；没有“强制使用这两招”的对照臂（见 training-log.md DIAG 节）。",
                   "来源：tools/train/runs/boss-v7-fresh/log.csv 的 train_use_* 列。竖线口径：自该次起此后每次更新的每局接受次数都 < 0.2；"
                   "改用“10 次更新滑动均值 < 0.1”则桃李苑第 %s、金矿第 %s 次。" % (
                       marks["ring"]["trailing10_mean_below_0.1"], marks["mine"]["trailing10_mean_below_0.1"])])
    return save(fig, out_dir, "train-boss-v7-fresh-abandon.png"), marks


# ---------------------------------------------------------------- 主流程

def main() -> None:
    ap = argparse.ArgumentParser(description="训练曲线（AI 虚拟玩家对局）")
    ap.add_argument("--runs", type=Path, default=REPO / "tools" / "train" / "runs")
    ap.add_argument("--out-dir", type=Path, default=FIG_DIR)
    ap.add_argument("--manifest", type=Path, default=MANIFEST_PATH)
    args = ap.parse_args()

    font = setup_cjk_font()
    base_style()
    runs = args.runs
    src = {
        "s1_log": runs / "student-s1" / "log.csv",
        "s1_ckpt": runs / "student-s1" / "eval_checkpoints.json",
        "s2_log": runs / "student-s2" / "log.csv",
        "s2_presets": runs / "student-s2" / "eval_presets.csv",
        "s2_init": runs / "student-s2" / "init_from.json",
        "b1_log": runs / "boss-b1" / "log.csv",
        "b2_log": runs / "boss-b2" / "log.csv",
        "fresh_log": runs / "boss-v7-fresh" / "log.csv",
        "explore_log": runs / "boss-v7-explore" / "log.csv",
    }
    for k, p in src.items():
        if not p.exists():
            raise SystemExit(f"缺少源文件：{rel(p)}")

    s1, s1_meta = read_log(src["s1_log"])
    s2, s2_meta = read_log(src["s2_log"])
    b1, b1_meta = read_log(src["b1_log"])
    b2, b2_meta = read_log(src["b2_log"])
    fresh, fresh_meta = read_log(src["fresh_log"])
    explore, explore_meta = read_log(src["explore_log"])
    s1_ckpt = json.loads(src["s1_ckpt"].read_text(encoding="utf-8"))
    s2_presets = read_presets_csv(src["s2_presets"])
    s2_init = json.loads(src["s2_init"].read_text(encoding="utf-8"))
    s2_init_steps = float(s2_init.get("source_env_steps") or s2_init.get("env_steps"))

    s2_steps = {int(r["update"]): r["env_steps"] for r in s2}
    args.out_dir.mkdir(parents=True, exist_ok=True)
    figs = {}
    figs["train-student-return.png"] = fig_student_return(s1, s2, s2_init_steps, args.out_dir)
    surv = preset_series(s1_ckpt, s2_presets, s2_init_steps, "student_survival_s_mean_env", "student_survival_s_mean_all",
                         s2_steps)
    figs["train-student-survival.png"] = fig_student_presets(
        surv, s2_init_steps, "学生平均存活（秒）", "学生平均存活（按 Boss 强度预设）",
        "train-student-survival.png", args.out_dir,
        "存活 = 每名学生从出生到被击倒的时间；对局结束（2 分钟截断或 Boss 被击倒）时仍活着的按结束时刻计入，"
        "所以 Boss 越早被打死，存活越短（novice 预设下阶段二平均局长从 92 s 降到 48 s，存活下降与此一致）。")
    hits = preset_series(s1_ckpt, s2_presets, s2_init_steps, "boss_hits_per_game_env", "boss_hits_mean", s2_steps)
    figs["train-student-hits.png"] = fig_student_presets(
        hits, s2_init_steps, "每局学生对 Boss 的有效命中", "学生命中 Boss（按 Boss 强度预设）",
        "train-student-hits.png", args.out_dir, "命中 = 全部学生合计的 Boss 有效受击次数。", fmt="{:.2f}")
    kpm = preset_series(s1_ckpt, s2_presets, s2_init_steps, "kills_per_min_env", "kills_per_min", s2_steps)
    figs["train-student-kpm.png"] = fig_student_presets(
        kpm, s2_init_steps, "Boss 每分钟击倒学生（越低 = 学生越会躲）", "Boss 每分钟击倒（按 Boss 强度预设）",
        "train-student-kpm.png", args.out_dir, "阶段一前期击倒下降最快，之后趋平。", fmt="{:.2f}")
    figs["train-boss-kills.png"] = fig_boss_kills(b1, b1_meta, args.out_dir)
    p, last_share = fig_boss_skills(b1, b1_meta, args.out_dir)
    figs["train-boss-skill-share.png"] = p

    figs["train-boss-v7-skill-counts.png"] = fig_boss_v7_counts(
        {"boss-b1": b1, "boss-b2": b2, "boss-v7-fresh": fresh, "boss-v7-explore": explore}, args.out_dir)
    figs["train-boss-v7-fresh-abandon.png"], abandon_marks = fig_boss_fresh_zoom(fresh, args.out_dir)

    kind = "AI 虚拟玩家对局（学生 / Boss 策略、脚本 Boss），不是真人数据"
    fig_src = {
        "train-student-return.png": ["s1_log", "s2_log"],
        "train-student-survival.png": ["s1_ckpt", "s2_presets", "s2_log", "s2_init"],
        "train-student-hits.png": ["s1_ckpt", "s2_presets", "s2_log", "s2_init"],
        "train-student-kpm.png": ["s1_ckpt", "s2_presets", "s2_log", "s2_init"],
        "train-boss-kills.png": ["b1_log"],
        "train-boss-skill-share.png": ["b1_log"],
        "train-boss-v7-skill-counts.png": ["b1_log", "b2_log", "fresh_log", "explore_log"],
        "train-boss-v7-fresh-abandon.png": ["fresh_log"],
    }
    fig_records = {k: fig_record(figs[k], "tools/report/training_curves.py", kind, [src[x] for x in fig_src[k]])
                   for k in figs}
    section = {
        "font": font,
        "sources": {k: {"path": rel(p), "sha256": sha256_file(p), "bytes": p.stat().st_size} for k, p in src.items()},
        "snapshots": {"student-s1": s1_meta, "student-s2": s2_meta, "boss-b1": b1_meta, "boss-b2": b2_meta,
                      "boss-v7-fresh": fresh_meta, "boss-v7-explore": explore_meta,
                      "student-s2_eval_presets_rows": len(s2_presets),
                      "student-s1_checkpoints": sorted(s1_ckpt["checkpoints"].keys())},
        "boss_b1_last_skill_share": last_share,
        "boss_v7_fresh_abandon_updates": abandon_marks,
        "note": "各训练日志均已结束：b1 第 7630 次、b2 第 2289 次、v7-fresh / v7-explore 第 1145 次更新。",
    }
    merge_manifest(args.manifest, "training_curves", section, fig_records)
    print(f"快照：student-s1 第 {s1_meta['last_update']} 次、student-s2 第 {s2_meta['last_update']} 次、"
          f"boss-b1 第 {b1_meta['last_update']} 次、boss-b2 第 {b2_meta['last_update']} 次、"
          f"v7-fresh 第 {fresh_meta['last_update']} 次、v7-explore 第 {explore_meta['last_update']} 次更新；"
          f"放弃更新号 {abandon_marks}")
    print(f"字体：{font or '未找到中文字体'}")


if __name__ == "__main__":
    main()
