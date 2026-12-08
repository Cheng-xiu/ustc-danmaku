"""把补丁写入网页内嵌内容 apps/web/src/content/patch.json（契约 §6.2：{version, name, notes, params}）。

用法（**由母代理安排运行，本任务只提供脚本**）：
    .venv/Scripts/python.exe -m tools.balance.embed --patch <run>/patch/patch_v7.json [--dry-run]

- 只写 version/name/notes/params 四个字段（证据留在运行目录与服务器，不打进单文件）。
- 写入前按参数表校验（--param-table，默认补丁上两级运行目录的 param_table.json）；拒绝演练补丁，除非 --allow-dryrun。
- 新版本号必须大于现有内嵌补丁的版本号（防止回退），除非 --allow-downgrade。
- 写入后需要重新构建单文件（npm run build）才会进 HTML；联网时以服务器补丁为准（契约 §6.2）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Sequence

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance.common import read_json, resolve, utf8_stdout  # noqa: E402
from tools.balance.make_patch import validate_patch_params  # noqa: E402

DEFAULT_TARGET = os.path.join("apps", "web", "src", "content", "patch.json")


def embedded_form(patch: dict) -> dict:
    return {"version": int(patch["version"]), "name": str(patch["name"]), "notes": str(patch.get("notes", "")),
            "params": [[str(k), v] for k, v in patch["params"]]}


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="把补丁写进网页内嵌 patch.json")
    ap.add_argument("--patch", required=True)
    ap.add_argument("--target", default=DEFAULT_TARGET)
    ap.add_argument("--param-table")
    ap.add_argument("--allow-dryrun", action="store_true")
    ap.add_argument("--allow-downgrade", action="store_true")
    ap.add_argument("--dry-run", action="store_true", help="只打印将写入的内容")
    a = ap.parse_args(argv)
    utf8_stdout()
    patch_path = resolve(a.patch)
    patch = read_json(patch_path)
    if patch.get("source") == "auto-balance-dryrun" and not a.allow_dryrun:
        raise SystemExit("这是演练补丁，默认不写入网页；确需写入加 --allow-dryrun")
    table_path = resolve(a.param_table) if a.param_table else os.path.join(
        os.path.dirname(os.path.dirname(patch_path)), "param_table.json")
    if not os.path.isfile(table_path):
        raise SystemExit("找不到参数表 %s（用 --param-table 指定）" % table_path)
    problems = validate_patch_params(patch["params"], read_json(table_path))
    if problems:
        raise SystemExit("参数表校验失败：\n" + "\n".join(problems))
    out = embedded_form(patch)
    target = resolve(a.target)
    if os.path.isfile(target) and not a.allow_downgrade:
        cur = read_json(target)
        if int(cur.get("version", 6)) >= out["version"]:
            raise SystemExit("内嵌补丁已是 v%s，不写入 v%d（--allow-downgrade 可强制）" % (cur.get("version"), out["version"]))
    text = json.dumps(out, ensure_ascii=False, indent=2) + "\n"
    if a.dry_run:
        print(text)
        return 0
    with open(target, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    print("已写入 %s：v%d「%s」，%d 个参数。需重新 npm run build 才会进入单文件。" % (a.target, out["version"], out["name"], len(out["params"])))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
