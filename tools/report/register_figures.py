"""把生成脚本之外的图补登进图清单（只记录溯源信息，不画图）。

背景：报告附录 G 的说法是“每张图在 `train-figures-manifest.json` 里能查到源文件 sha256”。
下列四张图来自旧版或一次性脚本，当前生成脚本不覆盖它们，定稿前用本脚本补登，避免清单与目录不一致：
- `balance-v7-shares.png`、`balance-v7-search.png`：由 `tools/balance/plot.py` 生成后改名，逐字节一致；
- `balance-v7-objective.png`：bal7 证据的一次性绘制，绘图脚本未入库，数值可由 `evidence_v7.json` 的 `objective_before/after` 复核；
- `three-loops.png`：`tools/report/three_loops.py`（该脚本不写清单）。

重跑：`.venv/Scripts/python.exe tools/report/register_figures.py`
"""
from __future__ import annotations

import sys
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from report_common import FIG_DIR, MANIFEST_PATH, REPO, fig_record, merge_manifest, rel  # noqa: E402

KIND = "AI 虚拟玩家对局（danmaku_eval / 训练环境），不是真人数据"
BAL7 = REPO / "tools" / "balance" / "runs" / "bal7"
EV = BAL7 / "patch" / "evidence_v7.json"


def main() -> None:
    figs = {
        "balance-v7-shares.png": fig_record(
            FIG_DIR / "balance-v7-shares.png", "tools/balance/plot.py（shares；输出名 balance_shares_v7.png，提交时改名）",
            KIND, [EV],
            note="复现：.venv/Scripts/python.exe -m tools.balance.plot shares --evidence tools/balance/runs/bal7/patch/evidence_v7.json；"
                 "与提交文件逐字节一致，仅文件名不同。"),
        "balance-v7-search.png": fig_record(
            FIG_DIR / "balance-v7-search.png", "tools/balance/plot.py（search；输出名 balance_search.png，提交时改名）",
            KIND, [BAL7 / "log.csv"],
            note="复现：.venv/Scripts/python.exe -m tools.balance.plot search --run tools/balance/runs/bal7；"
                 "与提交文件逐字节一致，仅文件名不同。"),
        "balance-v7-objective.png": fig_record(
            FIG_DIR / "balance-v7-objective.png", "无（bal7 证据的一次性绘制，绘图脚本未入库）",
            KIND, [EV],
            note="三格分别为目标函数总值、四招占比惩罚、单位能量收益离散度（v6→v7），数值 = evidence_v7.json 的 "
                 "objective_before/after（0.620/0.342/0.556 → 0.357/0.136/0.166）；被 balance-imbalance-by-version.png 取代后仅存档。"),
        "three-loops.png": fig_record(
            FIG_DIR / "three-loops.png", "tools/report/three_loops.py",
            "示意图（数据来自仓库内证据文件，非真人数据）",
            [REPO / "docs/final-sprint/report/report-draft.md"],
            note="复现：.venv/Scripts/python.exe tools/report/three_loops.py --out-dir docs/final-sprint/figures；"
                 "该脚本不写清单，因此由本脚本补登。"),
    }
    missing = [rel(p) for p, r in figs.items() if not (REPO / r["path"]).exists()]
    if missing:
        raise SystemExit(f"缺少图文件：{missing}")
    section = {"note": "补登：这些图没有写入清单的生成脚本；源文件与重跑命令见每项 note。"}
    merge_manifest(MANIFEST_PATH, "register_figures", section, figs)
    for name, r in figs.items():
        print(f"{name}  {r['png_sha256'][:16]}  {r['script']}")


if __name__ == "__main__":
    main()
