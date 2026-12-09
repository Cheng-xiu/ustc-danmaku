"""把补丁推到服务器：POST /api/admin/patches（契约 §7）。

用法：
    ADMIN_TOKEN=… .venv/Scripts/python.exe -m tools.balance.push --server http://<服务器> --patch <run>/patch/patch_v7.json

- ADMIN_TOKEN 只从环境变量读，不接受命令行参数（避免进 shell 历史）。
- 推送前在本地按参数表再校验一次（--param-table，默认补丁所在运行目录的 param_table.json）。
- 服务器补丁不可改写：同版本号已存在时返回 409 patch_exists。
- --dry-run 只打印将发送的内容摘要，不联网。
- 冻结窗口：本地时间落在 iterate.DEFAULT_FREEZE（2026-12-10 16:00 ～ 2026-12-11 02:00）内拒绝推送（新补丁会让旧补丁局
  patch_outdated 不计榜）；确需推送须显式 --allow-freeze，并打印醒目警告。窗口定义与 iterate.py 共用，不另写一份。
本脚本不自动运行；何时推送、推到哪台服务器由母代理安排。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request
from typing import Sequence

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance.common import read_json, resolve, utf8_stdout  # noqa: E402
from tools.balance.iterate import DEFAULT_FREEZE, is_frozen  # noqa: E402  冻结窗口与 iterate.py 共用同一定义
from tools.balance.make_patch import MAX_NAME, MAX_NOTES, validate_patch_params  # noqa: E402

PATCH_FIELDS = ("version", "name", "notes", "params", "evidence", "source")


def check_freeze(now: dt.datetime | None = None, allow: bool = False, freeze: dict | None = None) -> str | None:
    """冻结窗口检查。窗口外返回 None；窗口内且 allow=False 抛 SystemExit；窗口内且 allow=True 返回醒目警告文本。
    now 可注入（测试用），默认本地当前时间。"""
    now = now or dt.datetime.now()
    if not is_frozen(now, freeze or DEFAULT_FREEZE):
        return None
    fz = freeze or DEFAULT_FREEZE
    if not allow:
        raise SystemExit("拒绝推送：当前本地时间 %s 处于冻结窗口（%s ～ %s），新补丁会让旧补丁局不计榜；确需推送请显式加 --allow-freeze" % (
            now.strftime("%Y-%m-%d %H:%M"), fz["start"], fz["end"]))
    return "!" * 20 + " 警告：正在冻结窗口（%s ～ %s）内推送补丁（--allow-freeze）" % (fz["start"], fz["end"]) + " " + "!" * 20


def build_body(patch: dict) -> dict:
    body = {k: patch[k] for k in PATCH_FIELDS if k in patch}
    if not isinstance(body.get("version"), int) or body["version"] < 7:
        raise ValueError("version 必须是 ≥7 的整数")
    if not isinstance(body.get("name"), str) or not (1 <= len(body["name"]) <= MAX_NAME):
        raise ValueError("name 需为 1..%d 字符" % MAX_NAME)
    if len(body.get("notes", "")) > MAX_NOTES:
        raise ValueError("notes 超过 %d 字符" % MAX_NOTES)
    if len(body.get("source", "")) > 64:
        raise ValueError("source 超过 64 字符")
    if not body.get("params"):
        raise ValueError("params 为空")
    return body


def post_patch(server: str, body: dict, token: str, timeout: float = 30.0) -> tuple[int, dict | str]:
    url = server.rstrip("/") + "/api/admin/patches"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    if len(data) > 256 * 1024:
        raise ValueError("请求体 %d 字节，超过服务器上限 256 KiB" % len(data))
    req = urllib.request.Request(url, data=data, method="POST", headers={
        "content-type": "application/json; charset=utf-8", "authorization": "Bearer " + token})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "replace")
            code = r.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        code = e.code
    try:
        return code, json.loads(raw)
    except ValueError:
        return code, raw


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="推送平衡补丁到服务器（管理接口）")
    ap.add_argument("--server", required=True, help="服务器根地址，例如 http://127.0.0.1:8787")
    ap.add_argument("--patch", required=True, help="make_patch 生成的 patch_vN.json")
    ap.add_argument("--param-table", help="本地校验用参数表（默认补丁上两级运行目录的 param_table.json）")
    ap.add_argument("--allow-dryrun", action="store_true", help="允许推送 source 为 auto-balance-dryrun 的演练补丁")
    ap.add_argument("--allow-freeze", action="store_true", help="冻结窗口内仍然推送（会打印警告；一般不应使用）")
    ap.add_argument("--dry-run", action="store_true", help="只校验并打印，不发送")
    a = ap.parse_args(argv)
    utf8_stdout()
    patch_path = resolve(a.patch)
    patch = read_json(patch_path)
    body = build_body(patch)
    if body.get("source") == "auto-balance-dryrun" and not a.allow_dryrun and not a.dry_run:
        raise SystemExit("这是演练补丁（source=auto-balance-dryrun），默认不推送；确需推送加 --allow-dryrun")
    table_path = resolve(a.param_table) if a.param_table else os.path.join(
        os.path.dirname(os.path.dirname(patch_path)), "param_table.json")
    if os.path.isfile(table_path):
        problems = validate_patch_params(body["params"], read_json(table_path))
        if problems:
            raise SystemExit("本地参数表校验失败：\n" + "\n".join(problems))
    else:
        print("提示：找不到参数表 %s，跳过本地校验（服务器仍会校验硬边界）" % table_path)
    print("将推送 v%d「%s」：%d 个参数，source=%s → %s" % (body["version"], body["name"], len(body["params"]),
                                                     body.get("source", ""), a.server))
    if a.dry_run:
        return 0
    warn = check_freeze(allow=a.allow_freeze)
    if warn:
        print(warn)
    token = os.environ.get("ADMIN_TOKEN", "")
    if not token:
        raise SystemExit("环境变量 ADMIN_TOKEN 未设置")
    code, resp = post_patch(a.server, body, token)
    print("HTTP %d：%s" % (code, json.dumps(resp, ensure_ascii=False) if not isinstance(resp, str) else resp[:500]))
    return 0 if code in (200, 201) else 1


if __name__ == "__main__":
    raise SystemExit(main())
