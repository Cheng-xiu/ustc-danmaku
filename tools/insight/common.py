"""公共工具：读导出、读服务器常量、JSON 读写、中文输出。"""
from __future__ import annotations

import io
import json
import os
import re
import sys
import urllib.error
import urllib.request
from typing import Any, Iterable

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SERVER_SRC = os.path.join(REPO_ROOT, "apps", "server", "src")
DEFAULT_PREFS = os.path.join(REPO_ROOT, "tools", "insight", "bots", "preferences.json")

# 与 apps/server/src/features.mjs 的 PERSONA_FEATURES 同序（load_persona_features 会从源码再读一次并核对）
PERSONA_FEATURES = [
    "ringShare", "courseShare", "mineShare", "showerShare",
    "rejectRate", "meanNearestDist", "moveShare", "idleFullShare",
    "killsPerMin", "deathSec", "perkAttack", "perkSurvive", "perkEconomy",
]

# 核心人格预设（boss_ai_persona_name 顺序）与中文名
PERSONA_LABELS = {
    "brute": "莽夫", "control": "控场", "accountant": "精算", "wellness": "养生",
    "ring_fan": "桃李控", "mine_fan": "金矿控", "masher": "乱按", "balanced": "均衡",
}
PERSONA_ORDER = list(PERSONA_LABELS)


def utf8_stdout() -> None:
    """Windows 控制台默认 GBK，统一改成 UTF-8 输出。"""
    if hasattr(sys.stdout, "buffer") and (sys.stdout.encoding or "").lower() != "utf-8":
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace", line_buffering=True)


def resolve(path: str) -> str:
    return path if os.path.isabs(path) else os.path.join(REPO_ROOT, path)


def read_json(path: str) -> Any:
    with open(resolve(path), "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path: str, obj: Any) -> None:
    p = resolve(path)
    os.makedirs(os.path.dirname(p) or ".", exist_ok=True)
    with open(p, "w", encoding="utf-8", newline="\n") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")


def parse_ndjson(text: str) -> list[dict]:
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def http_request(url: str, *, method: str = "GET", token: str | None = None, body: Any = None,
                 timeout: float = 60.0) -> tuple[int, str]:
    headers = {}
    data = None
    if token:
        headers["authorization"] = "Bearer " + token
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["content-type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def read_export(src: str, since: str | None = None) -> list[dict]:
    """src 为 http(s) 服务器根地址（用 ADMIN_TOKEN 调 GET /api/admin/export）或本地 NDJSON 文件。"""
    if src.startswith("http://") or src.startswith("https://"):
        token = os.environ.get("ADMIN_TOKEN", "")
        if not token:
            raise SystemExit("读服务器导出需要 ADMIN_TOKEN 环境变量")
        url = src.rstrip("/") + "/api/admin/export" + (f"?since={since}" if since else "")
        code, text = http_request(url, token=token, timeout=300)
        if code != 200:
            raise SystemExit(f"导出失败：HTTP {code} {text[:300]}")
        return parse_ndjson(text)
    with open(resolve(src), "r", encoding="utf-8") as f:
        return parse_ndjson(f.read())


def _read_src(name: str) -> str:
    with open(os.path.join(SERVER_SRC, name), "r", encoding="utf-8") as f:
        return f.read()


def load_persona_features() -> list[str]:
    """从 apps/server/src/features.mjs 读 PERSONA_FEATURES（保证与服务器一致）；读不到时用本模块常量。"""
    try:
        src = _read_src("features.mjs")
    except OSError:
        return list(PERSONA_FEATURES)
    m = re.search(r"export const PERSONA_FEATURES = \[(.*?)\];", src, re.S)
    if not m:
        return list(PERSONA_FEATURES)
    return re.findall(r"'(\w+)'", m.group(1))


def load_server_bandit_params() -> dict:
    """从服务器推荐模块读取汤普森采样的参数，保证离线仿真与线上一致。

    返回 {prior:[a,b], targetDeathSec:[lo,hi], wBand, wContinue, restartWindowMs, source:{...}}。
    读取规则（正则，失败时退回注明的默认值并在 source 里写 'fallback'）：
      - recommend.mjs：`DEFAULT_TARGET_DEATH_SEC = [lo, hi]`；`priors[a.id] ?? [a, b]`（默认先验）；
        synthesizeReward 里 `return W1 * bandScore(...) + W2 * (continued ? 1 : 0)`。
      - features.mjs：updateSession 的 `restartWindowMs ?? N`。
      - config.mjs：`targetDeathSec: [lo, hi]`（服务器实际用的区间，优先于 recommend.mjs 的默认）。
    """
    out = {"prior": [1.0, 1.0], "targetDeathSec": [90.0, 300.0], "wBand": 0.6, "wContinue": 0.4,
           "restartWindowMs": 60000, "source": {}}
    try:
        rec = _read_src("recommend.mjs")
        m = re.search(r"DEFAULT_TARGET_DEATH_SEC\s*=\s*\[\s*([\d.]+)\s*,\s*([\d.]+)\s*\]", rec)
        if m:
            out["targetDeathSec"] = [float(m.group(1)), float(m.group(2))]
            out["source"]["targetDeathSec"] = "recommend.mjs"
        m = re.search(r"priors\[a\.id\]\s*\?\?\s*(?:EASY_PRIORS\[a\.tier\]\s*\?\?\s*)?\[\s*([\d.]+)\s*,\s*([\d.]+)\s*\]", rec)
        if m:
            out["prior"] = [float(m.group(1)), float(m.group(2))]
            out["source"]["prior"] = "recommend.mjs"
        m = re.search(r"return\s+([\d.]+)\s*\*\s*bandScore\([^)]*\)\s*\+\s*([\d.]+)\s*\*\s*\(continued", rec)
        if m:
            out["wBand"], out["wContinue"] = float(m.group(1)), float(m.group(2))
            out["source"]["weights"] = "recommend.mjs"
    except OSError:
        pass
    try:
        feat = _read_src("features.mjs")
        m = re.search(r"restartWindowMs\s*\?\?\s*(\d+)", feat)
        if m:
            out["restartWindowMs"] = int(m.group(1))
            out["source"]["restartWindowMs"] = "features.mjs"
    except OSError:
        pass
    try:
        cfg = _read_src("config.mjs")
        m = re.search(r"targetDeathSec:\s*\[\s*([\d.]+)\s*,\s*([\d.]+)\s*\]", cfg)
        if m:
            out["targetDeathSec"] = [float(m.group(1)), float(m.group(2))]
            out["source"]["targetDeathSec"] = "config.mjs"
    except OSError:
        pass
    for k in ("targetDeathSec", "prior", "weights", "restartWindowMs"):
        out["source"].setdefault(k, "fallback")
    return out


def band_score(death_sec: float | None, band: Iterable[float]) -> float:
    """与 recommend.mjs 的 bandScore 相同：区间内 1，区间外线性衰减到 0。"""
    lo, hi = band
    if death_sec is None or not isinstance(death_sec, (int, float)) or death_sec != death_sec:
        return 0.0
    if death_sec < lo:
        return max(0.0, death_sec / lo)
    if death_sec > hi:
        return max(0.0, 1.0 - (death_sec - hi) / hi)
    return 1.0


def synthesize_reward(abandoned: bool, death_sec: float | None, continued: bool, params: dict) -> float:
    """与 recommend.mjs 的 synthesizeReward 相同。"""
    if abandoned:
        return 0.0
    return params["wBand"] * band_score(death_sec, params["targetDeathSec"]) + params["wContinue"] * (1.0 if continued else 0.0)


def data_label(is_bot: bool, n: int | None = None) -> str:
    """图题/报告里的数据来源标注。"""
    return "AI 虚拟玩家" + (f"（n={n}）" if n is not None else "") if is_bot else f"真人（n={n if n is not None else '?'}）"
