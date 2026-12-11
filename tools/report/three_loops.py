"""三重自迭代示意图。

输出 docs/final-sprint/figures/three-loops.png 与 three-loops.svg。
用法：.venv/Scripts/python.exe tools/report/three_loops.py [--out-dir DIR]

图中“状态”一行是手写的进度说明（不是从数据读出的），进度变化后改 STATUS 再重跑。
"""
from __future__ import annotations

import argparse
import math
from pathlib import Path

from report_common import FIG_DIR, SERIES, TEXT, TEXT_2, base_style, rel, setup_cjk_font

import matplotlib.pyplot as plt
from matplotlib.patches import FancyArrowPatch, FancyBboxPatch

# 进度说明：只写已核对的事实（证据路径见 docs/final-sprint/report/report-draft.md）
STATUS_DATE = "2026-12-11"
STATUS = {
    1: "状态：学生 t1–t4 与 Boss b1 训练完成，已内嵌网页",
    2: "状态：补丁 v7 已上线；自适应闭环 3 轮后停止",
    3: "状态：管线已实现，仅 AI 虚拟玩家演练；真人数据 0 局",
}

DEFAULT_R = 1.75  # 环半径（数据坐标）

LOOPS = {
    1: dict(
        head="第一环", sub="AI 自博弈训练",
        color=SERIES[0], center=(3.4, 6.55), r=DEFAULT_R,
        steps=[
            "学生 PPO\n学会躲弹、反击",
            "检查点入对手池\n（第 N 届学生）",
            "Boss PPO\n对学生池训练",
            "留出种子评估\n导出 UDNN1 模型",
        ],
    ),
    2: dict(
        head="第二环", sub="AI 驱动自动平衡",
        color=SERIES[1], center=(12.6, 6.55), r=DEFAULT_R,
        steps=[
            "AI 对局统计\n四招占比、单位能量击倒",
            "目标函数\n占比·离散度·难度·人类项",
            "CMA-ES 搜索\n留出种子自助法复评",
            "平衡补丁 v7、v8…\n“教学改革第 N 版”",
        ],
    ),
    3: dict(
        head="第三环", sub="隐式反馈\n识别玩家倾向",
        color=SERIES[2], center=(8.0, 2.75), r=1.95,
        steps=[
            "服务器复算回放\n（成绩不信客户端）",
            "13 维行为特征\n（不用问卷）",
            "k-means 教授画像\n隐式 ALS 先验",
            "汤普森采样推荐\n（界面写明、可改）",
        ],
    ),
}


def draw_loop(ax, spec: dict) -> None:
    cx, cy = spec["center"]
    color, r = spec["color"], spec["r"]
    ax.add_patch(plt.Circle((cx, cy), r, fill=False, lw=10, color=color, alpha=0.12, zorder=1))
    # 顺时针弧形箭头：上 → 右 → 下 → 左
    for k in range(4):
        a0 = math.radians(90 - 90 * k - 24)
        a1 = math.radians(90 - 90 * (k + 1) + 24)
        p0 = (cx + r * math.cos(a0), cy + r * math.sin(a0))
        p1 = (cx + r * math.cos(a1), cy + r * math.sin(a1))
        ax.add_patch(FancyArrowPatch(p0, p1, connectionstyle="arc3,rad=-0.38",
                                     arrowstyle="-|>,head_length=7,head_width=4.5",
                                     lw=2, color=color, zorder=2))
    for k, text in enumerate(spec["steps"]):
        ang = math.radians(90 - 90 * k)
        x, y = cx + r * math.cos(ang), cy + r * math.sin(ang)
        ax.text(x, y, text, ha="center", va="center", fontsize=9.2, color=TEXT, zorder=4,
                linespacing=1.35,
                bbox=dict(boxstyle="round,pad=0.42,rounding_size=0.25", fc="white", ec=color, lw=1.6))
    ax.text(cx, cy + 0.25, spec["head"], ha="center", va="center",
            fontsize=15, fontweight="bold", color=color, zorder=3)
    ax.text(cx, cy - 0.12, spec["sub"], ha="center", va="top",
            fontsize=10, color=TEXT, zorder=3, linespacing=1.3)


def cross_arrow(ax, p0, p1, label, lxy, rad=0.0, ha="center"):
    ax.add_patch(FancyArrowPatch(p0, p1, connectionstyle=f"arc3,rad={rad}",
                                 arrowstyle="-|>,head_length=8,head_width=5", lw=1.6,
                                 color="#555555", linestyle=(0, (5, 3)), zorder=2))
    ax.text(lxy[0], lxy[1], label, ha=ha, va="center", fontsize=8.6, color=TEXT_2, zorder=5,
            linespacing=1.3, bbox=dict(boxstyle="round,pad=0.25", fc="white", ec="none", alpha=0.9))


def status_box(ax, x, y, text, color, ha="center"):
    ax.text(x, y, text, ha=ha, va="center", fontsize=8.8, color=color,
            bbox=dict(boxstyle="round,pad=0.3", fc="white", ec=color, lw=0.8))


def build(out_dir: Path) -> list[Path]:
    font = setup_cjk_font()
    base_style()
    fig, ax = plt.subplots(figsize=(16, 10.2), dpi=150)
    ax.set_xlim(0, 16)
    ax.set_ylim(-0.35, 10.2)
    ax.set_aspect("equal")
    ax.axis("off")

    ax.text(8.0, 9.85, "三重自迭代：AI 学着玩 → 游戏按 AI 表现自我平衡 → 按玩家行为识别倾向并推荐",
            ha="center", va="center", fontsize=15.5, fontweight="bold", color=TEXT)

    for idx, spec in LOOPS.items():
        draw_loop(ax, spec)
        cx, cy = spec["center"]
        if idx in (1, 2):
            status_box(ax, cx, cy + spec["r"] + 0.78, STATUS[idx], spec["color"])
        else:
            status_box(ax, cx + 2.45, cy - 1.5, STATUS[idx], spec["color"], ha="left")

    # 环与环之间的数据流（虚线）
    cross_arrow(ax, (5.95, 6.95), (10.05, 6.95),
                "训练出的各届学生、Boss 模型\n→ 进入平衡评估的对手池", (8.0, 7.55))
    cross_arrow(ax, (11.15, 4.95), (10.05, 3.45),
                "补丁上线：玩家在新版\n规则下对局", (11.85, 3.75), rad=-0.15, ha="left")
    cross_arrow(ax, (9.35, 4.45), (10.75, 5.25),
                "真人选招占比 → 人类项\n（只收可确认的真人数据）", (9.05, 5.45), rad=-0.15, ha="right")
    cross_arrow(ax, (6.75, 4.45), (5.05, 5.25),
                "推荐选用哪一届\nAI 学生", (5.55, 4.3), rad=0.15)
    cross_arrow(ax, (2.75, 4.4), (4.85, 2.55),
                "脚本人格 Boss 当 AI 虚拟玩家灌数\n（检验聚类与推荐，单独标注；\nNN 人格 Boss 未做）", (1.85, 3.0), rad=0.2)

    # 底部：共享核心
    ax.add_patch(FancyBboxPatch((1.0, -0.2), 14.0, 0.62, boxstyle="round,pad=0.02,rounding_size=0.18",
                                fc="#f4f4f4", ec="#9e9e9e", lw=1.2, zorder=1))
    ax.text(8.0, 0.11,
            "同一份纯 C 核心（packages/core）：原生训练环境 · Wasm 网页 · 服务器复算 —— 规则只有一套，默认路径逐位不变",
            ha="center", va="center", fontsize=10.5, color=TEXT)
    ax.text(15.9, -0.33, f"状态截至 {STATUS_DATE}；本图为示意，数字见报告证据路径",
            ha="right", va="top", fontsize=7.5, color=TEXT_2)

    out_dir.mkdir(parents=True, exist_ok=True)
    outs = [out_dir / "three-loops.png", out_dir / "three-loops.svg"]
    fig.savefig(outs[0], bbox_inches="tight", facecolor="white")
    fig.savefig(outs[1], bbox_inches="tight", facecolor="white")
    plt.close(fig)
    print(f"字体：{font or '未找到中文字体'}")
    for p in outs:
        print(f"已写出 {rel(p)}（{p.stat().st_size} 字节）")
    return outs


def main() -> None:
    ap = argparse.ArgumentParser(description="三重自迭代示意图")
    ap.add_argument("--out-dir", type=Path, default=FIG_DIR)
    build(ap.parse_args().out_dir)


if __name__ == "__main__":
    main()
