"""报告出图脚本的共用工具：中文字体、配色、输出路径。

只做出图辅助，不读写训练运行目录以外的状态。
"""
from __future__ import annotations

import hashlib
import os
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib import font_manager  # noqa: E402

for _stream in (sys.stdout, sys.stderr):  # Windows 控制台默认 GBK，统一 UTF-8 输出
    try:
        _stream.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):
        pass

REPO = Path(__file__).resolve().parents[2]
FIG_DIR = REPO / "docs" / "final-sprint" / "figures"
REPORT_DIR = REPO / "docs" / "final-sprint" / "report"

# 分类色（dataviz 参考调色板浅色版前 8 槽，固定顺序，不循环）
SERIES = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"]
TEXT = "#191919"
TEXT_2 = "#666666"
GRID = "#e6e6e6"
SURFACE = "#ffffff"

# 候选中文字体：(家族名, Windows 字体文件名)
_CJK_CANDIDATES = [
    ("Microsoft YaHei", "msyh.ttc"),
    ("SimHei", "simhei.ttf"),
    ("DengXian", "Deng.ttf"),
    ("Noto Sans CJK SC", None),
    ("Source Han Sans SC", None),
    ("WenQuanYi Micro Hei", None),
]


def setup_cjk_font() -> str | None:
    """注册并启用一款系统中文字体；找不到时在 stderr 报告并返回 None。"""
    windir = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    for family, filename in _CJK_CANDIDATES:
        if filename and (windir / filename).exists():
            try:
                font_manager.fontManager.addfont(str(windir / filename))
            except Exception:  # 字体文件损坏等，换下一个
                continue
        names = {f.name for f in font_manager.fontManager.ttflist}
        if family in names:
            plt.rcParams["font.family"] = "sans-serif"
            plt.rcParams["font.sans-serif"] = [family, "DejaVu Sans"]
            plt.rcParams["axes.unicode_minus"] = False
            return family
    print("警告：没有找到可用的中文字体（Microsoft YaHei / SimHei / DengXian / Noto Sans CJK），"
          "图中中文可能显示为方框。", file=sys.stderr)
    return None


def base_style() -> None:
    plt.rcParams.update({
        "figure.facecolor": SURFACE,
        "axes.facecolor": SURFACE,
        "axes.edgecolor": "#bdbdbd",
        "axes.labelcolor": TEXT,
        "axes.titlecolor": TEXT,
        "axes.grid": True,
        "grid.color": GRID,
        "grid.linewidth": 0.8,
        "xtick.color": TEXT_2,
        "ytick.color": TEXT_2,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "lines.linewidth": 2.0,
        "legend.frameon": False,
        "svg.fonttype": "path",
    })


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def rel(path: Path) -> str:
    try:
        return path.resolve().relative_to(REPO).as_posix()
    except ValueError:
        return str(path)


# ---------------------------------------------------------------- 总清单（train-figures-manifest.json）

MANIFEST_PATH = REPORT_DIR / "train-figures-manifest.json"
MANIFEST_NOTE = ("所有图都由 tools/report/ 下的脚本从真实日志生成；每张图记录生成脚本、PNG 自身 sha256、"
                 "源文件路径与 sha256。数据口径见每张图的 data_kind：AI 虚拟玩家对局，或“真人数据，n=…”。")


def src_record(path: Path) -> dict:
    """源文件记录：路径、sha256、字节数（文件不存在时抛错，不静默）。"""
    return {"path": rel(path), "sha256": sha256_file(path), "bytes": path.stat().st_size}


def fig_record(png: Path, script: str, data_kind: str, sources: list[Path], **extra) -> dict:
    rec = {"path": rel(png), "png_sha256": sha256_file(png), "script": script, "data_kind": data_kind,
           "sources": [src_record(p) for p in sources]}
    rec.update(extra)
    return rec


def merge_manifest(path: Path, script: str, section: dict, figures: dict) -> None:
    """把一个脚本的结果并入总清单：scripts[script] = section，figures 逐项覆盖。其它脚本的内容原样保留。

    旧格式（training_curves 早期直接写在顶层）读入时迁移为 scripts.training_curves，不丢字段。"""
    import json
    from datetime import datetime
    cur: dict = {}
    if path.exists():
        cur = json.loads(path.read_text(encoding="utf-8"))
    if "scripts" not in cur:
        legacy = {k: v for k, v in cur.items() if k not in ("figures",)}
        legacy_figs = cur.get("figures", {})
        cur = {"scripts": {"training_curves_legacy_snapshot": legacy} if legacy else {}, "figures": {}}
        for name, p in legacy_figs.items():  # 旧格式的 figures 只有路径；下面由 training_curves 重写
            cur["figures"][name] = {"path": p, "note": "旧格式遗留，重跑 training_curves.py 后覆盖"}
    cur["note"] = MANIFEST_NOTE
    cur["generated_at"] = datetime.now().astimezone().isoformat(timespec="seconds")
    cur["scripts"][script] = section
    cur["figures"].update(figures)
    legacy_key = "training_curves_legacy_snapshot"
    if script == "training_curves" and legacy_key in cur["scripts"]:
        del cur["scripts"][legacy_key]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(cur, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"已写出 {rel(path)}（脚本 {script}，{len(figures)} 张图）")
