#!/usr/bin/env python
"""报告证据归档：把被 .gitignore 忽略的 runs/ 下的小型证据文件复制到
docs/final-sprint/evidence/<来源>/ 入库，并生成 MANIFEST.json 与 README.md。

用法（仓库根）：
    .venv/Scripts/python.exe tools/report/archive_evidence.py [--budget-mb 5]

约定：
- 只读 runs 目录；不复制 .pt/.udnn/.dll/.exe/.pkl 等模型与二进制，不复制大文件。
- 大 CSV/JSONL 抽样：log.csv 保留首行、末行、所有带 eval_* 值的行，以及等间隔抽样行；
  抽样信息写入 MANIFEST。
- 可重跑：第二次运行覆盖更新；MANIFEST 记录新 sha256，除时间字段外内容确定。
- 全部是 AI 虚拟玩家数据，没有任何真人数据。
"""
import argparse, csv, datetime, hashlib, io, json, math, os, shutil, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
EVID = ROOT / "docs" / "final-sprint" / "evidence"
RUN_ROOTS = {"train": ROOT / "tools/train/runs",
             "balance": ROOT / "tools/balance/runs",
             "insight": ROOT / "tools/insight/runs"}
SKIP_EXT = {".pt", ".udnn", ".dll", ".exe", ".pkl", ".png", ".bin"}
SKIP_NAMES = {"export.ndjson"}          # 1 MB 以上的原始导出，不入库
MAX_COPY = 400 * 1024                   # 单个直接复制文件上限
# 个别必需但略超上限的证据（按原路径）：matrix.json 是 81 格原始结果，拆开会破坏可复现性。
MAX_COPY_OVERRIDE = {"tools/train/runs/stalemate-matrix/matrix.json": 600 * 1024}
LOG_TARGET_ROWS = 150                   # log.csv 抽样目标行数
JSONL_KEEP = 20                         # candidates.jsonl 保留的行数

# 来源 -> 目录（相对各自 runs 根）；* 表示整个目录递归
PLAN = {
    "train": ["student-s1", "student-s2", "student-s3", "student-s3-trial",
              "student-s3-trial.out", "boss-b1", "boss-b1-trial", "boss-b1-abort1",
              "e2", "heldout", "tiers", "trial1.out", "trial2.out", "boss-b1-trial.out",
              # 第 4/5 波：v7 补丁下的 Boss 续训、诊断与终评（不含 .udnn/.pt 模型；log.csv 抽样）
              "boss-final", "boss-b2", "boss-v7-diag", "boss-v7-fresh", "boss-v7-explore",
              # 僵局诊断与修复（2026-12-09）：矩阵 81 格、拆解、参数扫描、v8b 候选与 30 分钟对照
              "stalemate-matrix", "stalemate-fix"],
    # bal7：补丁产物、holdout.json、ess_*.json、log.csv、top.json 直接复制；candidates.jsonl 抽样；state.pkl 被跳过。
    # 不归档 adapt-main（自适应迭代仍在运行，归档要等它结束）。
    "balance": ["dryrun", "verify", "bal7", "stalemate-fix",   # v8b/139–143 候选补丁（<40 KB）
                "adapt-main"],   # 三轮已停止；candidates.jsonl 抽样、state.pkl 跳过
    "insight": ["dryrun"],
}

def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()

def sample_csv(src: Path):
    """返回 (抽样后的字节, 原行数, 保留行数)。"""
    with open(src, newline="", encoding="utf-8") as f:
        rows = list(csv.reader(f))
    head, body = rows[0], rows[1:]
    if body and len(body[-1]) != len(head):   # 训练进行中可能读到半行
        body = body[:-1]
    n = len(body)
    step = max(1, math.ceil(n / LOG_TARGET_ROWS))
    ev = [i for i, h in enumerate(head) if h.startswith("eval_")]
    keep = []
    for i, r in enumerate(body):
        if i == 0 or i == n - 1 or i % step == 0 or any(r[j] != "" for j in ev):
            keep.append(r)
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(head); w.writerows(keep)
    return buf.getvalue().encode("utf-8"), n, len(keep), step

def sample_jsonl(src: Path):
    lines = [l for l in src.read_text(encoding="utf-8").splitlines() if l.strip()]
    n = len(lines)
    step = max(1, math.ceil(n / JSONL_KEEP))
    keep = [l for i, l in enumerate(lines) if i % step == 0 or i == n - 1]
    return ("\n".join(keep) + "\n").encode("utf-8"), n, len(keep), step

def summarize_skipped(skipped):
    """跳过清单按（目录, 原因）聚合，避免逐个列出上千个检查点。"""
    agg = {}
    for s in skipped:
        d = s["path"].rsplit("/", 1)[0]
        k = (d, s["reason"])
        a = agg.setdefault(k, {"dir": d, "reason": s["reason"], "count": 0, "examples": []})
        a["count"] += 1
        if len(a["examples"]) < 2:
            a["examples"].append(s["path"].rsplit("/", 1)[1])
    return sorted(agg.values(), key=lambda a: a["dir"])

def iter_sources(kind: str):
    root = RUN_ROOTS[kind]
    for name in PLAN[kind]:
        p = root / name
        if p.is_file():
            yield p
        elif p.is_dir():
            for q in sorted(p.rglob("*")):
                if q.is_file():
                    yield q

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--budget-mb", type=float, default=8.0)
    args = ap.parse_args()
    old = set()
    mf = EVID / "MANIFEST.json"
    if mf.exists():
        old = {e["new_path"] for e in json.loads(mf.read_text(encoding="utf-8"))["files"]}
    entries, skipped, total = [], [], 0
    now = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    for kind in PLAN:
        for src in iter_sources(kind):
            rel = src.relative_to(RUN_ROOTS[kind]).as_posix()
            orig = f"tools/{kind}/runs/{rel}"
            if src.suffix.lower() in SKIP_EXT or src.name in SKIP_NAMES:
                skipped.append({"path": orig, "reason": "模型/二进制/大型原始导出，不归档"}); continue
            dst = EVID / kind / rel
            note = None
            if src.name == "log.csv" or src.suffix == ".csv" and src.stat().st_size > MAX_COPY:
                data, n, k, step = sample_csv(src)
                note = f"抽样：原 {n} 行，保留 {k} 行（首末行 + 全部含 eval_* 值的行 + 每 {step} 行取 1）"
            elif src.suffix in (".jsonl", ".ndjson") and src.stat().st_size > MAX_COPY:
                data, n, k, step = sample_jsonl(src)
                note = f"抽样：原 {n} 行，保留 {k} 行（每 {step} 行取 1 + 末行）"
            elif src.stat().st_size > MAX_COPY_OVERRIDE.get(orig, MAX_COPY):
                skipped.append({"path": orig, "reason": f"大于 {MAX_COPY//1024} KB，不归档"}); continue
            else:
                data = src.read_bytes()
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(data)
            total += len(data)
            entries.append({"origin_path": orig, "new_path": dst.relative_to(ROOT).as_posix(),
                            "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data),
                            "origin_sha256": sha256(src), "origin_bytes": src.stat().st_size,
                            "sampled": note, "copied_at": now})
    if total > args.budget_mb * 1024 * 1024:
        sys.exit(f"总大小 {total} 字节超过预算 {args.budget_mb} MB，请收紧抽样")
    new = {e["new_path"] for e in entries}
    for stale in old - new:                      # 清理上次归档、这次不再归档的文件
        p = ROOT / stale
        if p.is_file() and EVID in p.parents:
            p.unlink()
    manifest = {"generated_at": now, "data_kind": "AI 虚拟玩家数据，无真人数据",
                "total_bytes": total, "file_count": len(entries),
                "files": entries, "skipped_summary": summarize_skipped(skipped)}
    mf.write_text(json.dumps(manifest, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"归档 {len(entries)} 个文件，{total/1024:.0f} KB；跳过 {len(skipped)} 个")

if __name__ == "__main__":
    main()
