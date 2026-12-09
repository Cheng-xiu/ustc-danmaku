"""第三环图表核对与登记（AI 虚拟玩家对局 / 模拟用户）。

图本身由 tools/insight/report.py 生成（已入库 docs/final-sprint/figures/insight_*.png）。本脚本不改动那些图，只做三件事：
1. 用同一输入（tools/insight/runs/dryrun/{cluster,bandit,bandit_server}.json）把图重新生成到临时目录，逐字节比较
   已入库的 5 张 PNG（matplotlib 同版本下是确定性的）；不一致就在 manifest 里写明，不静默；
2. 把 cluster.json 里的关键数字与 docs/final-sprint/insight.md 记载的数字核对（k、轮廓系数、匈牙利准确率、遗憾）；
3. 把 5 张图、PNG sha256、源文件 sha256 并入 docs/final-sprint/report/train-figures-manifest.json（scripts.insight_figures）。

用法：.venv/Scripts/python.exe tools/report/insight_figures.py [--run DIR]
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from report_common import FIG_DIR, MANIFEST_PATH, REPO, fig_record, merge_manifest, rel, sha256_file

FIGS = {
    "insight_bot_pca.png": ("画像聚类（PCA 散点）", ["cluster"]),
    "insight_bot_confusion.png": ("虚拟玩家混淆矩阵（已知人格 × 簇）", ["cluster"]),
    "insight_bot_share.png": ("画像占比", ["cluster"]),
    "insight_regret_continue.png": ("汤普森采样累计遗憾（回报 = 是否继续）", ["bandit"]),
    "insight_regret_server.png": ("汤普森采样累计遗憾（回报 = 服务器合成）", ["bandit", "bandit_server"]),
}


def main() -> None:
    ap = argparse.ArgumentParser(description="第三环图表核对与登记")
    ap.add_argument("--run", type=Path, default=REPO / "tools" / "insight" / "runs" / "dryrun")
    ap.add_argument("--manifest", type=Path, default=MANIFEST_PATH)
    args = ap.parse_args()

    src = {"cluster": args.run / "cluster.json", "bandit": args.run / "bandit.json",
           "bandit_server": args.run / "bandit_server.json"}
    for p in src.values():
        if not p.exists():
            raise SystemExit(f"缺少源文件：{rel(p)}")
    for name in FIGS:
        if not (FIG_DIR / name).exists():
            raise SystemExit(f"缺少已入库图：{rel(FIG_DIR / name)}（先运行 tools/insight/report.py）")

    # 1. 重新生成并逐字节比较
    with tempfile.TemporaryDirectory() as tmp:
        cmd = [sys.executable, "-m", "tools.insight.report", "--cluster", str(src["cluster"]), "--bandit", str(src["bandit"]),
               "--bandit-server", str(src["bandit_server"]), "--out", tmp]
        r = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           env={**__import__("os").environ, "PYTHONUTF8": "1"})
        if r.returncode != 0:
            raise SystemExit("tools.insight.report 运行失败：\n" + r.stdout + r.stderr)
        same = {n: (Path(tmp) / n).exists() and sha256_file(Path(tmp) / n) == sha256_file(FIG_DIR / n) for n in FIGS}
    for n, ok in same.items():
        print(f"{'一致' if ok else '不一致'}：{n}")

    # 2. 数字核对
    c = json.loads(src["cluster"].read_text(encoding="utf-8"))["bot"]
    sil = c["silhouette"]
    checks = {"k": c["k"], "silhouette_k3": round(sil["3"], 3), "silhouette_k4": round(sil["4"], 3),
              "silhouette_k5": round(sil["5"], 3)}
    val = c.get("validation") or {}
    checks["hungarian_accuracy"] = round(val["matchedAccuracy"], 3) if "matchedAccuracy" in val else None
    checks["hungarian_ceiling"] = val.get("matchedAccuracyCeiling")
    expected = {"k": 5, "silhouette_k3": 0.268, "silhouette_k4": 0.310, "silhouette_k5": 0.323,
                "hungarian_accuracy": 0.599, "hungarian_ceiling": 0.625}
    mismatch = {k: (checks[k], v) for k, v in expected.items() if checks[k] != v}
    print("insight.md 数字核对：", "全部一致" if not mismatch else f"不一致 {mismatch}", checks)

    kind = "AI 虚拟玩家（isBot 机器人 8 人格 × 4，384 局；遗憾曲线为模拟用户，已知偏好）；不是真人数据"
    recs = {}
    for name, (title, keys) in FIGS.items():
        recs[name] = fig_record(FIG_DIR / name, "tools/insight/report.py（复用；由 tools/report/insight_figures.py 核对）", kind,
                                [src[k] for k in keys], title=title, regenerated_identical=same[name],
                                insight_md="docs/final-sprint/insight.md §4.2、§4.4")
    section = {"run_dir": rel(args.run), "all_regenerated_identical": all(same.values()), "insight_md_check": checks,
               "insight_md_mismatch": mismatch,
               "caveat": ("旧演练版（臂名 t1:250…t4:1000，n=384）；线上档位版（k=5，轮廓系数 0.342，匈牙利准确率 0.518）"
                          "在 tools/insight/runs/live-lab/，图未单独入库。真人局数 0，聚类/先验全部来自机器人。")}
    merge_manifest(args.manifest, "insight_figures", section, recs)
    if not all(same.values()) or mismatch:
        sys.exit(1)


if __name__ == "__main__":
    main()
