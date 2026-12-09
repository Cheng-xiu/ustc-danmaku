"""试玩后的一键真人数据分析（只取 isBot=false；AI 虚拟玩家数据仅作对照，分开画）。

用法（仓库根，Git Bash）：
    .venv/Scripts/python.exe tools/playtest/human_report.py [--server http://82.47.146.198] [--since 毫秒或ISO时间]
        [--export 本地NDJSON] [--out docs/final-sprint/playtest] [--min-runs 10]
管理令牌只从 ~/.danmaku/admin_token（或环境变量 ADMIN_TOKEN）读取，不打印、不写入任何输出。

输出（docs/final-sprint/playtest/）：
    human-report.md        汇总表（样本 < min-runs 局时只出表，不出结论；n = 0 时写“暂无真人数据”）
    human-summary.json     同一份汇总的机器可读版（含 AI 对照，来源分开标注）
    human-objective.json   第二环 objective 的 human 项（顶层 "data_source":"human…"，格式见 balance.md §5；n=0 时 skills 为 null，objective 会忽略）
    insight-response.json  GET /api/insight 的原始完整响应（objective 也接受这种来源）
    human-*.png            图（仅当真人局数 ≥ min-runs；图题标明“真人数据，n=…”；AI 对照另画并标明 AI 虚拟玩家）
全部表述区分“真人”与“AI 虚拟玩家”；真人 = 注册时没有声明 isBot 的玩家（未经实名或人机验证）。
"""
from __future__ import annotations

import argparse
import os
import statistics
import sys
from collections import Counter, defaultdict

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.insight.common import http_request, parse_ndjson, read_json, resolve, utf8_stdout, write_json  # noqa: E402
from tools.insight.features import build_rows  # noqa: E402

SKILLS = ("ring", "course", "mine", "shower")
SKILL_NAMES = ("桃李苑", "课表", "金矿", "淋浴")
PLAY_MODES = ("classic", "standard", "daily", "duel")  # tutorial / gallery 不计入对局统计
TOKEN_FILE = os.path.join(os.path.expanduser("~"), ".danmaku", "admin_token")


def read_token() -> str:
    t = os.environ.get("ADMIN_TOKEN", "").strip()
    if not t and os.path.isfile(TOKEN_FILE):
        with open(TOKEN_FILE, "r", encoding="utf-8") as f:
            t = f.read().strip()
    if not t:
        raise SystemExit("找不到管理令牌：需要 ~/.danmaku/admin_token 或 ADMIN_TOKEN 环境变量")
    return t


def fetch_export(server: str, since: str | None) -> list[dict]:
    url = server.rstrip("/") + "/api/admin/export" + (f"?since={since}" if since else "")
    code, text = http_request(url, token=read_token(), timeout=300)
    if code != 200:
        raise SystemExit(f"导出失败：HTTP {code}（响应内容不在此打印）")
    return parse_ndjson(text)


def energy_shares(runs: list[dict]) -> dict:
    """四招能量占比：按局累加 extStats.patterns[i].energySpent（汇总占比），同时给出“每局占比的平均”。"""
    tot = [0.0] * 4
    per_run = []
    for r in runs:
        ps = (r.get("extStats") or {}).get("patterns")
        if not ps or len(ps) < 4:
            continue
        e = [float(p.get("energySpent") or 0) for p in ps[:4]]
        s = sum(e)
        if s <= 0:
            continue
        for i in range(4):
            tot[i] += e[i]
        per_run.append([x / s for x in e])
    s = sum(tot)
    pooled = [x / s for x in tot] if s > 0 else None
    mean_run = [sum(p[i] for p in per_run) / len(per_run) for i in range(4)] if per_run else None
    return {"runsUsed": len(per_run), "pooled": pooled, "perRunMean": mean_run}


def quantiles(vals: list[float]) -> dict | None:
    if not vals:
        return None
    v = sorted(vals)
    q = lambda p: v[min(len(v) - 1, int(p * (len(v) - 1) + 0.5))]  # noqa: E731
    return {"min": v[0], "p25": q(0.25), "median": q(0.5), "p75": q(0.75), "max": v[-1], "mean": sum(v) / len(v)}


def summarize(rows_all: list[dict], feat_rows: list[dict]) -> dict:
    """rows_all：导出行（同一来源）；feat_rows：features.build_rows 的对应行（含 continued）。"""
    play = [r for r in rows_all if r.get("mode") in PLAY_MODES]
    players = {r["playerId"] for r in rows_all}
    play_players = {r["playerId"] for r in play}
    by_player = Counter(r["playerId"] for r in play)
    ended = [r for r in play if r.get("outcome") == "dead"]
    kills = [r["kills"] for r in play if isinstance(r.get("kills"), int)]
    gpa = [r["gpaHundredths"] / 100 for r in play if isinstance(r.get("gpaHundredths"), int)]
    labeled = [f for f in feat_rows if f["continued"] is not None]
    persona_runs = Counter(((r.get("persona") or {}).get("name") or "（无）") for r in play)
    last_persona = {}
    for r in sorted(play, key=lambda x: x["runId"]):
        last_persona[r["playerId"]] = (r.get("persona") or {}).get("name") or "（无）"
    return {
        "accounts": len(players), "accountsWithPlay": len(play_players),
        "runsAll": len(rows_all), "runs": len(play),
        "modes": dict(Counter(r.get("mode") for r in rows_all)),
        "outcomes": dict(Counter(r.get("outcome") for r in play)), "bossDeadRuns": len(ended),
        "countedRuns": sum(1 for r in play if r.get("counted")),
        "runsPerPlayer": quantiles(list(by_player.values())),
        "kills": quantiles(kills), "gpa": quantiles(gpa),
        "killsHistogram": dict(sorted(Counter(min(k // 5 * 5, 50) for k in kills).items())),
        "energyShare": energy_shares(play),
        "tiers": dict(Counter((r.get("recipe") or {}).get("tier") or "（无）" for r in play)),
        "personaRuns": dict(persona_runs), "personaLastPerPlayer": dict(Counter(last_persona.values())),
        "retention": {
            "labeledRuns": len(labeled),
            "restartWithin60s": (sum(1 for f in labeled if f["continued"]) / len(labeled)) if labeled else None,
            "playersWith2PlusRuns": sum(1 for c in by_player.values() if c >= 2),
            "definition": "本局结束后 60 秒内同一玩家又开一局（读自下一局的本局会话快照）；每位玩家最后一局无下一局，按删失不计",
        },
        "patchVersions": dict(Counter(r.get("patchVersion") for r in play)),
    }


def pct(x, d=1):
    return "—" if x is None else f"{x * 100:.{d}f}%"


def num(x, d=1):
    return "—" if x is None else f"{x:.{d}f}"


def qrow(name, q):
    return f"| {name} | " + (" | ".join(num(q[k]) for k in ("min", "p25", "median", "p75", "max", "mean")) if q else "— | — | — | — | — | —") + " |"


def render_md(h: dict, b: dict, a: dict, min_runs: int) -> str:
    out = ["# 试玩真人数据汇总", "",
           f"生成时间：{a['generatedAt']}　数据源：`{a['server']}` 管理接口导出（`since={a['since'] or '全部'}`）",
           "口径：**真人** = 注册时未声明 isBot 的玩家（未经实名或人机验证）；**AI 虚拟玩家** = isBot 账号（脚本 AI），两者在下文始终分开。教学/图鉴局不计入对局统计。", ""]
    if h["runs"] == 0:
        out += ["## 暂无真人数据", "",
                f"导出共 {a['exportRows']} 行，其中真人 0 局（账号 {h['accounts']} 个）；AI 虚拟玩家 {b['runs']} 局（{b['accounts']} 个账号）。",
                "真人开始试玩后重新运行本脚本即可。AI 虚拟玩家数据不能当作真人结论。", ""]
        return "\n".join(out)
    small = h["runs"] < min_runs
    out += [f"## 真人数据，n = {h['runs']} 局" + ("（样本不足，只列表格，不作结论）" if small else ""), "",
            "| 项 | 数值 |", "|---|---|",
            f"| 真人账号数（有对局 / 全部） | {h['accountsWithPlay']} / {h['accounts']} |",
            f"| 对局数（计入统计 / 含教学图鉴） | {h['runs']} / {h['runsAll']} |",
            "| 各模式局数 | " + "，".join(f"{k} {v}" for k, v in sorted(h["modes"].items())) + " |",
            "| 结局 | " + "，".join(f"{k} {v}" for k, v in sorted(h["outcomes"].items())) + f"（Boss 死亡 {h['bossDeadRuns']} 局） |",
            f"| 补丁版本 | " + "，".join(f"v{k}×{v}" for k, v in sorted(h["patchVersions"].items(), key=lambda x: str(x[0]))) + " |",
            f"| 每人局数（中位 / 最多） | {num(h['runsPerPlayer']['median'], 0) if h['runsPerPlayer'] else '—'} / {num(h['runsPerPlayer']['max'], 0) if h['runsPerPlayer'] else '—'} |", "",
            "### 击倒数与 GPA", "", "| 指标 | 最小 | P25 | 中位 | P75 | 最大 | 均值 |", "|---|---|---|---|---|---|---|",
            qrow("击倒数", h["kills"]), qrow("GPA", h["gpa"]), "",
            "击倒数按 5 个一档的直方（50 表示 ≥50）：" + "，".join(f"{k}–{k + 4 if k < 50 else '∞'}：{v}" for k, v in h["killsHistogram"].items()), "",
            "### 四招能量占比", "", "| 招式 | 真人（汇总） | 真人（每局平均） | AI 虚拟玩家（汇总，对照） |", "|---|---|---|---|"]
    hp, hm, bp = h["energyShare"]["pooled"], h["energyShare"]["perRunMean"], b["energyShare"]["pooled"]
    for i, n in enumerate(SKILL_NAMES):
        out.append(f"| {n} | {pct(hp[i]) if hp else '—'} | {pct(hm[i]) if hm else '—'} | {pct(bp[i]) if bp else '—'} |")
    out += ["", f"真人用于占比的局数 {h['energyShare']['runsUsed']}；AI 虚拟玩家 {b['energyShare']['runsUsed']} 局（n={b['runs']}，脚本 AI，仅作对照）。", "",
            "### 留存（隐式，不问卷）", "",
            f"- 60 秒内再开一局的比例：**{pct(h['retention']['restartWithin60s'])}**（有下一局可判的 {h['retention']['labeledRuns']} 局）；"
            f"至少打了 2 局的真人：{h['retention']['playersWith2PlusRuns']} / {h['accountsWithPlay']}。",
            f"- 口径：{h['retention']['definition']}。", "",
            "### 推荐档位与画像分布", "",
            "| 档位 | " + " | ".join(sorted(h["tiers"])) + " |", "|---|" + "---|" * len(h["tiers"]),
            "| 局数 | " + " | ".join(str(h["tiers"][k]) for k in sorted(h["tiers"])) + " |", "",
            "画像（服务器上传时按最近质心算出；质心来自 AI 虚拟玩家聚类，真人样本足够前只是“最接近的机器人画像”）：", "",
            "| 画像 | 局数 | 玩家（按各自最后一局） |", "|---|---|---|"]
    for k in sorted(set(h["personaRuns"]) | set(h["personaLastPerPlayer"])):
        out.append(f"| {k} | {h['personaRuns'].get(k, 0)} | {h['personaLastPerPlayer'].get(k, 0)} |")
    out += [""]
    if small:
        out += [f"> 样本 < {min_runs} 局：只提供上表，不下结论，不画图。"]
    else:
        out += ["> 样本已达到出图门槛，但仍是小样本；用于决定补丁与档位前，请结合 `docs/final-sprint/balance.md` 的真人数据下限与回放复核。",
                "", "图：`human-kills.png`（击倒数分布）、`human-energy.png`（四招能量占比，真人与 AI 分开两栏）、`human-tiers-personas.png`。"]
    out += ["", f"## AI 虚拟玩家对照（脚本 AI，n = {b['runs']} 局，{b['accounts']} 个账号）", "",
            "击倒中位 " + num((b["kills"] or {}).get("median")) + "；Boss 死亡 " + str(b["bossDeadRuns"]) + " 局；这些不是真人数据。", ""]
    return "\n".join(out)


def make_figures(outdir: str, h: dict, b: dict) -> list[str]:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib import font_manager
    names = {f.name for f in font_manager.fontManager.ttflist}
    for n in ("Microsoft YaHei", "SimHei", "DengXian", "Noto Sans CJK SC"):
        if n in names:
            plt.rcParams["font.sans-serif"] = [n, "DejaVu Sans"]
            break
    plt.rcParams["axes.unicode_minus"] = False
    files = []
    blue, orange, grey = "#257de0", "#f47230", "#999999"

    fig, ax = plt.subplots(figsize=(7, 3.8))
    hist = h["killsHistogram"]
    ks = sorted(hist)
    ax.bar([f"{k}–{k + 4}" if k < 50 else "≥50" for k in ks], [hist[k] for k in ks], color=blue)
    ax.set_title(f"真人数据，n={h['runs']} 局：击倒数分布", loc="left")
    ax.set_xlabel("击倒数（每 5 个一档）"); ax.set_ylabel("局数")
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)
    fig.tight_layout(); p = os.path.join(outdir, "human-kills.png"); fig.savefig(p, dpi=140); plt.close(fig); files.append(p)

    fig, axes = plt.subplots(1, 2, figsize=(9, 3.8), sharey=True)
    for ax, side, color, title in ((axes[0], h, blue, f"真人数据，n={h['runs']} 局"), (axes[1], b, grey, f"AI 虚拟玩家（脚本 AI，对照），n={b['runs']} 局")):
        sh = side["energyShare"]["pooled"] or [0, 0, 0, 0]
        ax.bar(SKILL_NAMES, [x * 100 for x in sh], color=color)
        ax.set_title(title, loc="left", fontsize=10)
        for s in ("top", "right"):
            ax.spines[s].set_visible(False)
    axes[0].set_ylabel("能量占比（%）")
    fig.suptitle("四招能量占比（真人与 AI 分开画，不合并）", x=0.01, ha="left", fontsize=11)
    fig.tight_layout(); p = os.path.join(outdir, "human-energy.png"); fig.savefig(p, dpi=140); plt.close(fig); files.append(p)

    fig, axes = plt.subplots(1, 2, figsize=(9, 3.6))
    t = h["tiers"]; axes[0].bar(sorted(t), [t[k] for k in sorted(t)], color=orange)
    axes[0].set_title(f"真人数据，n={h['runs']} 局：推荐档位分布", loc="left", fontsize=10)
    pr = h["personaRuns"]; axes[1].barh(sorted(pr), [pr[k] for k in sorted(pr)], color=blue)
    axes[1].set_title(f"真人数据，n={h['runs']} 局：画像分布", loc="left", fontsize=10)
    for ax in axes:
        for s in ("top", "right"):
            ax.spines[s].set_visible(False)
    fig.tight_layout(); p = os.path.join(outdir, "human-tiers-personas.png"); fig.savefig(p, dpi=140); plt.close(fig); files.append(p)
    return files


def objective_doc(h: dict) -> dict:
    """第二环 objective 的 human 项（balance.md §5）：顶层声明 data_source human；n=0 时 skills 为 null，objective 会忽略。"""
    es = h["energyShare"]
    sk = {k: es["pooled"][i] for i, k in enumerate(SKILLS)} if es["pooled"] else None
    return {
        "data_source": "human players (server replay-verified, isBot=false)",
        "isBot": False,
        "n": es["runsUsed"],
        "patternShare": {"skills": sk, "runsUsed": es["runsUsed"]},
        "skills": sk,
        "note": "占比 = 真人各局 extStats.patterns[i].energySpent 汇总后归一化；由 tools/playtest/human_report.py 从 /api/admin/export 的 isBot=false 行生成，不含任何 AI 虚拟玩家数据。"
                + ("" if sk else " 目前没有真人数据（n=0），skills 为 null。"),
    }


def main(argv=None) -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(description="试玩后的真人数据分析（只取 isBot=false）")
    ap.add_argument("--server", default="http://82.47.146.198")
    ap.add_argument("--since", default=None)
    ap.add_argument("--export", default=None, help="改读本地 NDJSON 导出文件（离线复现/测试用）")
    ap.add_argument("--out", default="docs/final-sprint/playtest")
    ap.add_argument("--min-runs", type=int, default=10)
    a = ap.parse_args(argv)

    if a.export:
        with open(resolve(a.export), "r", encoding="utf-8") as f:
            raw = parse_ndjson(f.read())
    else:
        raw = fetch_export(a.server, a.since)
    humans = [r for r in raw if not r.get("isBot")]
    bots = [r for r in raw if r.get("isBot")]
    feat = build_rows(raw)
    f_h = [f for f in feat if not f["isBot"]]
    f_b = [f for f in feat if f["isBot"]]
    h = summarize(humans, f_h)
    b = summarize(bots, f_b)
    meta = {"generatedAt": __import__("datetime").datetime.now().astimezone().isoformat(timespec="seconds"),
            "server": a.server if not a.export else a.export, "since": a.since, "exportRows": len(raw), "minRuns": a.min_runs}

    outdir = resolve(a.out)
    os.makedirs(outdir, exist_ok=True)
    md = render_md(h, b, meta, a.min_runs)
    with open(os.path.join(outdir, "human-report.md"), "w", encoding="utf-8", newline="\n") as f:
        f.write(md)
    write_json(os.path.join(outdir, "human-summary.json"),
               {"meta": meta, "human": h, "aiVirtualPlayers": b,
                "note": "human = isBot=false；aiVirtualPlayers = isBot=true 的脚本 AI，仅作对照，不可混算"})
    write_json(os.path.join(outdir, "human-objective.json"), objective_doc(h))
    if not a.export:
        code, text = http_request(a.server.rstrip("/") + "/api/insight")
        if code == 200:
            import json
            write_json(os.path.join(outdir, "insight-response.json"), json.loads(text))
    figs = []
    if h["runs"] >= a.min_runs:
        figs = make_figures(outdir, h, b)
    if h["runs"] == 0:
        print(f"暂无真人数据（导出 {len(raw)} 行：真人 0 局，AI 虚拟玩家 {b['runs']} 局）。已写 {a.out}/human-report.md 等文件。")
    else:
        print(f"真人 {h['accountsWithPlay']} 人 {h['runs']} 局（AI 虚拟玩家 {b['runs']} 局仅作对照）；"
              + ("样本不足，只出表" if h["runs"] < a.min_runs else f"出图 {len(figs)} 张") + f"。输出目录 {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
