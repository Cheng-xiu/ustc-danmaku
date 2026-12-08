"""生成平衡补丁：补丁 JSON、参数前后对照（Markdown）、证据 JSON、中文更新日志。

用法：
    .venv/Scripts/python.exe -m tools.balance.make_patch --run tools/balance/runs/dryrun [--version 7] [--dryrun]

- 补丁格式（契约 §6.2 / §7）：{version, name, notes, params:[[键, 值]…], evidence, source}。
  params 是“相对默认配置”的完整覆盖（契约 §3.2：每次都在默认配置上写参数），所以包含基线补丁里仍保留的改动；
  值为 960×720 参考值。version 从 7 起；name 形如“教学改革第 1 版”（= version − 6）。
- 更新日志只描述真实变化（相对上一版补丁），每条写“改前→改后”与依据；依据是该招在基线 AI 评估里的表现，
  并注明参数是联合搜索得出、单项理由不代表单独的因果证据。
- 没有通过留出复评选定的候选（holdout.final.label 为 null）时拒绝生成，除非 --force。
数据口径：证据全部来自 AI 虚拟玩家对局；人类项如有使用，单独标注样本量。
"""
from __future__ import annotations

import argparse
import os
import sys
from typing import Sequence

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance.common import (PATTERN_ZH, PATTERNS, key_direction, key_pattern, key_perk, key_zh, read_json,  # noqa: E402
                                  rel, resolve, utf8_stdout, write_json)
from tools.balance.space import clean_value, same_value, table_by_key  # noqa: E402

MAX_NOTES = 4000
MAX_NAME = 64


def patch_name(version: int, dryrun: bool = False) -> str:
    n = "教学改革第 %d 版" % (version - 6)
    return ("【演练】" + n) if dryrun else n


def validate_patch_params(params: list, table: dict, tune_keys: Sequence[str] = ()) -> list[str]:
    """返回问题列表（空 = 通过）：键存在、无重复、整数键为整数、在硬边界内；tune_keys 里的键还须在调参区间内。"""
    by = table_by_key(table)
    problems, seen = [], set()
    tune_keys = set(tune_keys)
    for kv in params:
        if not (isinstance(kv, (list, tuple)) and len(kv) == 2 and isinstance(kv[0], str)):
            problems.append("格式不对：%r" % (kv,))
            continue
        k, v = kv
        if k in seen:
            problems.append("键重复：%s" % k)
        seen.add(k)
        info = by.get(k)
        if info is None:
            problems.append("未知键：%s" % k)
            continue
        if not isinstance(v, (int, float)) or v != v:
            problems.append("%s 值不是有限数" % k)
            continue
        if int(info["is_int"]) and float(v) != int(v):
            problems.append("%s 是整数键但值 %r 不是整数" % (k, v))
        if v < info["hard_min"] or v > info["hard_max"]:
            problems.append("%s=%r 超出硬边界 [%g, %g]" % (k, v, info["hard_min"], info["hard_max"]))
        if k in tune_keys and (v < info["tune_min"] - 1e-6 or v > info["tune_max"] + 1e-6):
            problems.append("%s=%r 超出调参区间 [%g, %g]" % (k, v, info["tune_min"], info["tune_max"]))
    return problems


def fmt(v) -> str:
    if isinstance(v, int) or float(v).is_integer():
        return str(int(v))
    return ("%.4f" % float(v)).rstrip("0").rstrip(".")


def pct(v: float) -> str:
    return "%.0f%%" % (100.0 * v)


def diff_rows(table: dict, prev: dict, new: dict) -> list[dict]:
    """全部与默认或上一版不同的键：默认值、上一版、新版。按参数表顺序。"""
    rows = []
    for p in table["params"]:
        k = p["key"]
        d = float(p["default"])
        a = float(prev.get(k, d))
        b = float(new.get(k, d))
        if same_value(p, a, d) and same_value(p, b, d):
            continue
        rows.append({"key": k, "zh": key_zh(k), "default": clean_value(p, d), "from": clean_value(p, a),
                     "to": clean_value(p, b), "changed": not same_value(p, a, b)})
    return rows


def pattern_evidence(p: str, before: dict, after: dict, after_ci: dict, band) -> tuple[int, str]:
    """返回 (该招的单项需求方向, 依据文字)。需求：占比低于下限 → +1（应加强），高于上限 → −1（应削弱），区间内 → 0。"""
    bp = before["overall"]["patterns"]
    share = bp[p]["energy_share"]
    effs = [bp[q]["kills_per_100_energy"] for q in PATTERNS]
    mean_eff = sum(effs) / 4.0
    ratio = bp[p]["kills_per_100_energy"] / mean_eff if mean_eff > 0 else 0.0
    if share < band[0]:
        need, s = +1, "能量占比 %s，低于 %s 下限" % (pct(share), pct(band[0]))
    elif share > band[1]:
        need, s = -1, "能量占比 %s，高于 %s 上限" % (pct(share), pct(band[1]))
    else:
        need, s = 0, "能量占比 %s，在目标区间内" % pct(share)
    a = after["overall"]["patterns"][p]["energy_share"]
    c = after_ci.get("overall.%s.energy_share" % p)
    tail = "改后 %s" % pct(a)
    if c:
        tail += "（留出 95%% 区间 %s–%s）" % (pct(c[0]), pct(c[1]))
    return need, "基线 AI 评估：%s，每百能量击倒为四招均值的 %.2f 倍；%s" % (s, ratio, tail)


NEED_REASON = {+1: "该招能量占比低于下限", -1: "该招能量占比高于上限"}


def change_word(r: dict) -> int:
    d = key_direction(r["key"])
    sign = 1 if float(r["to"]) > float(r["from"]) else -1
    return d * sign if d else 0


def change_line(r: dict, need: int | None) -> str:
    """单条参数变化。need：该招单项需求方向（+1 应加强，−1 应削弱，0 已在区间内，None 非招式键）。"""
    eff = change_word(r)
    head = "- %s %s→%s（%s）" % (r["zh"], fmt(r["from"]), fmt(r["to"]), {1: "加强", -1: "削弱", 0: "调整"}[eff])
    if need is None:
        return head + "。"
    if eff != 0 and eff == need:
        return "%s，因为%s。" % (head, NEED_REASON[need])
    if need == 0:
        return head + "：联合搜索中的配套调整（该招占比已在目标区间内）。"
    if eff == 0:
        return head + "：联合搜索中的配套调整（该参数对强弱的方向不确定）。"
    return head + "：联合搜索中的配套调整，方向与该招单项需求相反。"


def changelog(rows: list[dict], before: dict, after: dict, after_ci: dict, band, header: str, tiers_summary: list[str],
              human_line: str | None) -> str:
    lines = [header, ""]
    changed = [r for r in rows if r["changed"]]
    if not changed:
        lines.append("本版没有参数变化。")
    for p in PATTERNS:
        rs = [r for r in changed if key_pattern(r["key"]) == p]
        if not rs:
            continue
        need, ev = pattern_evidence(p, before, after, after_ci, band)
        lines.append("%s｜%s。" % (PATTERN_ZH[p], ev))
        lines.extend(change_line(r, need) for r in rs)
    perks = [r for r in changed if key_perk(r["key"])]
    if perks:
        lines.append("强化｜与四招参数联合搜索得出（本轮评估不单独统计各强化的选择率）：")
        lines.extend(change_line(r, None) for r in perks)
    others = [r for r in changed if not key_pattern(r["key"]) and not key_perk(r["key"])]
    if others:
        lines.append("全局｜联合搜索得出：")
        lines.extend(change_line(r, None) for r in others)
    lines.append("")
    lines.append("说明：以上数值由 CMA-ES 在四招与强化参数上联合搜索得出，参数之间有联动；“因为”后列的是该招在基线评估中的表现，"
                 "不代表每一项单独都有因果证据。全部评估数据来自 AI 虚拟玩家对局（不是真人数据）。")
    if tiers_summary:
        lines.append("")
        lines.append("各学生档位（AI 评估，留出种子）：")
        lines.extend("- " + s for s in tiers_summary)
    if human_line:
        lines.append("")
        lines.append(human_line)
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="由留出复评结果生成平衡补丁与说明")
    ap.add_argument("--run", required=True, help="search/holdout 的运行目录")
    ap.add_argument("--holdout", help="默认 <run>/holdout.json")
    ap.add_argument("--label", help="选哪个候选（默认 holdout.final.label）")
    ap.add_argument("--version", type=int, help="补丁版本（默认 max(7, 基线版本+1)）")
    ap.add_argument("--name", help="补丁名（默认“教学改革第 N 版”）")
    ap.add_argument("--dryrun", action="store_true", help="演练：名称与说明标注【演练】，source 记为 auto-balance-dryrun")
    ap.add_argument("--out-dir", help="默认 <run>/patch")
    ap.add_argument("--force", action="store_true", help="没有选定候选时也生成（用 --label 指定）")
    a = ap.parse_args(argv)
    utf8_stdout()
    run_dir = resolve(a.run)
    hold = read_json(resolve(a.holdout) if a.holdout else os.path.join(run_dir, "holdout.json"))
    table = read_json(os.path.join(run_dir, "param_table.json"))
    space = read_json(os.path.join(run_dir, "space.json"))
    cfg = read_json(os.path.join(run_dir, "config.used.json"))
    label = a.label or hold["final"]["label"]
    if not label:
        if not a.force:
            raise SystemExit("留出复评没有选定候选：%s（如确需生成，用 --label rankN --force）" % hold["final"]["reason"])
        raise SystemExit("--force 需要同时给 --label")
    cands = {c["label"]: c for c in hold["candidates"]}
    if label not in cands:
        raise SystemExit("找不到候选 %s（可选：%s）" % (label, ", ".join(cands)))
    cand, base = cands[label], cands["baseline"]
    base_patch = hold.get("base_patch") or {"version": 6, "params": []}
    base_version = int(base_patch.get("version", 6))
    version = a.version or max(7, base_version + 1)
    if version < 7:
        raise SystemExit("补丁版本必须 ≥ 7")
    if version <= base_version:
        raise SystemExit("补丁版本 %d 不大于基线补丁版本 %d" % (version, base_version))
    name = a.name or patch_name(version, a.dryrun)
    if len(name) > MAX_NAME:
        raise SystemExit("补丁名超过 %d 字符" % MAX_NAME)

    by = table_by_key(table)
    order = {p["key"]: p["index"] for p in table["params"]}
    params = sorted(([k, clean_value(by[k], v)] for k, v in cand["params"].items()), key=lambda kv: order[kv[0]])
    problems = validate_patch_params(params, table, space["keys"])
    if problems:
        raise SystemExit("补丁校验失败：\n" + "\n".join(problems))
    prev = {str(k): float(v) for k, v in base_patch.get("params", [])}
    new = {k: float(v) for k, v in params}
    rows = diff_rows(table, prev, new)

    band = hold["objective_config"]["share_band"]
    before, after = base["metrics"], cand["metrics"]
    bci, aci = base["ci95"], cand["ci95"]
    tiers_summary = []
    for t in hold["eval"]["tiers"]:
        n = t["name"]
        bt, at = before["tiers"][n], after["tiers"][n]
        parts = ["能量占比 " + "/".join(pct(bt["patterns"][p]["energy_share"]) for p in PATTERNS) + " → " +
                 "/".join(pct(at["patterns"][p]["energy_share"]) for p in PATTERNS) + "（桃李苑/课表/金矿/淋浴）"]
        if "kills_3min" in bt:
            parts.append("三分钟击倒中位 %s→%s" % (fmt(round(bt["kills_3min"]["median"], 1)), fmt(round(at["kills_3min"]["median"], 1))))
        parts.append("Boss 中位存活 %s→%s 秒（截断于 %s 秒）" % (fmt(round(bt["survival_sec"]["median"])),
                                                         fmt(round(at["survival_sec"]["median"])), fmt(bt["survival_sec"]["censored_at"])))
        tiers_summary.append("%s：%s" % (n, "；".join(parts)))
    human = hold.get("human")
    human_line = None
    if human and human.get("n", 0) > 0:
        human_line = "人类项：使用了 %d 局真人对局的选招占比（权重 %.2f，真人数据，与 AI 评估分开统计）。" % (
            human["n"], min(1.0, human["n"] / float(hold["objective_config"]["human_n_full"])))
    else:
        human_line = "人类项：本版没有可用的真人选招数据（权重 0）。"
    header = "%s（v%d）：基于 AI 评估的自动平衡%s。" % (name, version, "演练，非正式补丁" if a.dryrun else "")
    notes = changelog(rows, before, after, aci, band, header, tiers_summary, human_line)
    if len(notes) > MAX_NOTES:
        notes = notes[:MAX_NOTES - 20] + "\n…（完整内容见证据文件）"

    obj_before = {k: base["point"]["objective." + k] for k in ["total"] + list(base["objective"]["terms"].keys())}
    obj_after = {k: cand["point"]["objective." + k] for k in obj_before}
    metric_table = []
    for n in sorted(cand["point"].keys()):
        metric_table.append({"metric": n, "before": base["point"].get(n), "before_ci95": bci.get(n),
                             "after": cand["point"].get(n), "after_ci95": aci.get(n),
                             "delta": cand["delta_vs_baseline"][n]["point"], "delta_ci95": cand["delta_vs_baseline"][n]["ci95"]})
    top_path = os.path.join(run_dir, "top.json")
    top = read_json(top_path) if os.path.isfile(top_path) else {}
    evidence = {
        "data_source": "AI virtual players (danmaku_eval: script/model Boss x script/model students), not human data",
        "patch_version": version, "patch_name": name, "dryrun": bool(a.dryrun), "candidate": label,
        "selection": hold["final"],
        "param_table": {"config_version": table.get("config_version"), "default_config_hash": table.get("config_hash"),
                        "count": len(table["params"])},
        "search": {"method": "CMA-ES (cma %s)" % cfg.get("_cma_version", ""), "space_keys": space["keys"],
                   "settings": cfg.get("search"), "search_seeds": hold.get("search_seeds"),
                   "generations_done": top.get("generations_done"), "search_objective": cand.get("search_total")},
        "holdout": {"seeds": hold["holdout_seeds"], "bootstrap": hold["bootstrap"]},
        "eval": hold["eval"], "objective_config": hold["objective_config"],
        "objective_before": obj_before, "objective_after": obj_after,
        "objective_delta_ci95": cand["delta_vs_baseline"]["objective.total"]["ci95"],
        "metrics": metric_table,
        "human": human,
        "base_patch": {"version": base_version, "name": base_patch.get("name"), "params": base_patch.get("params", [])},
        "diff": rows,
    }
    compact = {
        "data_source": evidence["data_source"], "dryrun": bool(a.dryrun),
        "holdout": evidence["holdout"], "objective_before": obj_before, "objective_after": obj_after,
        "objective_delta_ci95": evidence["objective_delta_ci95"], "selection": hold["final"],
        "overall_energy_share": {p: {"before": base["point"]["overall.%s.energy_share" % p],
                                     "after": cand["point"]["overall.%s.energy_share" % p],
                                     "after_ci95": aci.get("overall.%s.energy_share" % p)} for p in PATTERNS},
        "human_runs": (human or {}).get("n", 0),
        "evidence_file": "evidence_v%d.json" % version,
    }
    patch = {"version": version, "name": name, "notes": notes, "params": params, "evidence": compact,
             "source": "auto-balance-dryrun" if a.dryrun else "auto-balance:cma-es"}

    out_dir = resolve(a.out_dir) if a.out_dir else os.path.join(run_dir, "patch")
    os.makedirs(out_dir, exist_ok=True)
    write_json(os.path.join(out_dir, "patch_v%d.json" % version), patch)
    write_json(os.path.join(out_dir, "evidence_v%d.json" % version), evidence)
    md = ["# %s 参数对照（v%d）" % (name, version), "",
          "数值为 960×720 参考场地上的值。“上一版”= v%d（%s）。" % (base_version, base_patch.get("name") or "默认配置"), "",
          "| 键 | 中文 | 默认 | 上一版 | 本版 | 变化 |", "|---|---|---|---|---|---|"]
    for r in rows:
        md.append("| `%s` | %s | %s | %s | %s | %s |" % (r["key"], r["zh"], fmt(r["default"]), fmt(r["from"]), fmt(r["to"]),
                                                       "是" if r["changed"] else ""))
    md += ["", "## 目标函数（留出种子，越小越好）", "", "| 项 | 改前 | 改后 | 差值 95% 区间 |", "|---|---|---|---|"]
    for k in obj_before:
        dci = cand["delta_vs_baseline"]["objective." + k]["ci95"]
        md.append("| %s | %.4f | %.4f | [%.4f, %.4f] |" % (k, obj_before[k], obj_after[k], dci[0], dci[1]))
    md += ["", "数据来源：AI 虚拟玩家对局（不是真人数据）。证据：`evidence_v%d.json`。" % version, ""]
    with open(os.path.join(out_dir, "diff_v%d.md" % version), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(md))
    with open(os.path.join(out_dir, "changelog_v%d.md" % version), "w", encoding="utf-8", newline="\n") as f:
        f.write(notes + "\n")
    print("已生成 %s：%d 个参数（其中本版改动 %d 个），目标值 %.4f→%.4f" % (
        rel(os.path.join(out_dir, "patch_v%d.json" % version)), len(params), sum(1 for r in rows if r["changed"]),
        obj_before["total"], obj_after["total"]))
    print(notes)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
