"""每局特征表：从 GET /api/admin/export（NDJSON）读取，按 isBot 分成真人与 AI 虚拟玩家两张表。

用法：
    ADMIN_TOKEN=… .venv/Scripts/python.exe -m tools.insight.features --export http://127.0.0.1:8080 --out runs/x/features.json
    .venv/Scripts/python.exe -m tools.insight.features --export runs/x/export.ndjson --out runs/x/features.json

每行（每局）保留：
- 服务器复算得到的 13 维 PERSONA_FEATURES（`features` 字段；缺失为 None），以及附加的 kills/ticks/abandoned；
- 配方：`recipe.tier`、`recipe.mix`、`mode` → 配方键 "档位:混合比例:模式"，臂 id "档位:混合比例"（与服务器 armId 相同）；
- 会话：`continued` = 同一玩家下一局的 `session.restartedWithin60s`（即“本局结束后 60 秒内再开一局”），最后一局为 None（删失）；
  只认下一局的本局快照（`session.source == 'run'`），旧局退回的 `player_latest` 不是那一局的状态，同样按删失（None）；
- 已知人格：只对机器人取 `botMeta.persona`（自称，真人为 None）。
真人与机器人绝不混在一张表里。
"""
from __future__ import annotations

import argparse
import os
import sys
from collections import defaultdict

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.insight.common import load_persona_features, read_export, utf8_stdout, write_json  # noqa: E402

TRACKED_MODES = {"classic", "standard", "daily", "duel"}  # tutorial/gallery 不更新会话


def _order_key(row: dict) -> tuple:
    """同一玩家的局按会话时钟排序：session.lastEndAt（本局结束时刻：机器人为虚拟时钟），没有时用上传时间，再按 runId。"""
    s = row.get("session") or {}
    end = s.get("lastEndAt") if s.get("source") == "run" else None
    return (end if isinstance(end, (int, float)) else row.get("createdAt", 0), row.get("runId", 0))


def build_rows(export_rows: list[dict], feature_names: list[str] | None = None) -> list[dict]:
    names = feature_names or load_persona_features()
    by_player: dict[str, list[dict]] = defaultdict(list)
    for r in export_rows:
        if r.get("mode") in TRACKED_MODES:
            by_player[r["playerId"]].append(r)
    out = []
    for pid, runs in by_player.items():
        runs.sort(key=_order_key)
        for i, r in enumerate(runs):
            nxt = runs[i + 1] if i + 1 < len(runs) else None
            cont = None
            if nxt is not None:
                ns = nxt.get("session") or {}
                # 只认下一局自己的会话快照（source == 'run'）。旧局的 'player_latest' 是玩家“当前”状态，
                # 其 restartedWithin60s 描述的是玩家最近一局，不是这一局之后的那一局，用它会贴错标签；按删失处理。
                v = ns.get("restartedWithin60s") if ns.get("source") == "run" else None
                cont = bool(v) if v is not None else None
            f = r.get("features") or {}
            recipe = r.get("recipe") or {}
            tier = recipe.get("tier")
            mix = recipe.get("mix")
            if mix is None:
                mix = 0
            bm = r.get("botMeta") or {}
            out.append({
                "runId": r["runId"], "playerId": pid, "isBot": bool(r.get("isBot")), "mode": r.get("mode"),
                "outcome": r.get("outcome"), "kills": r.get("kills"), "ticks": r.get("ticks"),
                "deathSec": f.get("deathSec"), "abandoned": bool(f.get("abandoned", r.get("outcome") == "abandon")),
                "tier": tier, "mix": mix, "arm": f"{tier}:{mix}" if tier else None,
                "recipe": f"{tier}:{mix}:{r.get('mode')}" if tier else None,
                "continued": cont, "persona": bm.get("persona") if r.get("isBot") else None,
                "serverPersona": (r.get("persona") or {}).get("name"),
                "features": {k: f.get(k) for k in names},
            })
    out.sort(key=lambda x: x["runId"])
    return out


def split_tables(rows: list[dict]) -> dict:
    """{'human': [...], 'bot': [...]}——两边分开，永不合并。"""
    return {"human": [r for r in rows if not r["isBot"]], "bot": [r for r in rows if r["isBot"]]}


def summarize(rows: list[dict]) -> dict:
    players = {r["playerId"] for r in rows}
    labeled = [r for r in rows if r["continued"] is not None]
    return {
        "runs": len(rows), "players": len(players),
        "dead": sum(1 for r in rows if r["outcome"] == "dead"),
        "abandon": sum(1 for r in rows if r["outcome"] == "abandon"),
        "labeledContinue": len(labeled),
        "continueRate": (sum(1 for r in labeled if r["continued"]) / len(labeled)) if labeled else None,
        "recipes": sorted({r["recipe"] for r in rows if r["recipe"]}),
    }


def main(argv=None) -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(description="从服务器导出构建每局特征表（真人与 AI 虚拟玩家分开）")
    ap.add_argument("--export", required=True, help="服务器根地址（需 ADMIN_TOKEN）或本地 NDJSON 文件")
    ap.add_argument("--since", default=None)
    ap.add_argument("--save-export", default=None, help="把原始 NDJSON 另存一份（从服务器读时有用）")
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    raw = read_export(a.export, a.since)
    if a.save_export:
        import json
        with open(a.save_export, "w", encoding="utf-8", newline="\n") as f:
            for r in raw:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
    names = load_persona_features()
    tables = split_tables(build_rows(raw, names))
    doc = {
        "featureNames": names,
        "note": "human = 未声明为机器人的玩家（未经实名或人机验证）；bot = isBot 的 AI 虚拟玩家。两表分开使用。",
        "summary": {"human": summarize(tables["human"]), "bot": summarize(tables["bot"])},
        "human": tables["human"], "bot": tables["bot"],
    }
    write_json(a.out, doc)
    print(f"导出 {len(raw)} 行 → 真人 {len(tables['human'])} 局 / AI 虚拟玩家 {len(tables['bot'])} 局 → {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
