"""搜索空间：从 sim --dump-params 读参数表，把选定键的调参区间归一化到 [0,1]。

- 参数表来源：`build/native/sim.exe --dump-params`（契约 §3.2；也可用 --param-table 指定已导出的 JSON）。
- 默认键集 = 四招相关 25 个键 + 12 个强化幅度（共 37 维）；可用白名单（键名或 `前缀*`）改写。
- 归一化：x = (v - tune_min) / (tune_max - tune_min)。解码时整数四舍五入，浮点按“区间宽度/10 的十进制步长”取整，
  使补丁可读；取整后一律夹回 [tune_min, tune_max]（调参区间必然落在硬边界内）。
- 死区 deadzone（配置 space.deadzone，默认 0）：归一化坐标离基线不足死区宽度时取基线值，让补丁更稀疏。
- 起点（基线）= 默认值叠加当前补丁（补丁值都是 960×720 参考值，契约 §3.2）。解码值与基线相差不足半步时
  直接取基线值，保证“不改”在离散后仍可表达。
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import math
import os
import subprocess
import sys
from dataclasses import dataclass, field
from typing import Iterable, Sequence

import numpy as np

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.balance.common import ROOT, key_zh, read_json, resolve, utf8_stdout  # noqa: E402

DEFAULT_SIM_CANDIDATES = (
    os.path.join("build", "native", "sim.exe"),
    os.path.join("build", "native", "apps", "sim", "sim.exe"),
    os.path.join("build", "native", "sim"),
)

# 四招相关 25 个键（不含：课表 corridor_width——手动路径只作校验、调参区间仅 110..130；
# 各招 active_ticks / entry_inset——只影响时长与出生位置，先不搜）
PATTERN_KEYS_DEFAULT = (
    "ring.cost", "ring.windup_ticks", "ring.bullet_speed", "ring.wave_count",
    "ring.manual_shots_per_wave", "ring.manual_arc_span_deg",
    "course.cost", "course.windup_ticks", "course.bullet_speed", "course.wave_count",
    "course.manual_shots_per_wave", "course.lane_spread_px",
    "mine.cost", "mine.windup_ticks", "mine.bullet_speed", "mine.wave_count",
    "mine.manual_shots_per_wave", "mine.manual_arc_span_deg", "mine.spawn_safety_radius",
    "shower.cost", "shower.windup_ticks", "shower.bullet_speed", "shower.wave_count",
    "shower.corridor_width", "shower.manual_density_pitch_px",
)
PERK_MAGNITUDE_KEYS = tuple("perk.%s.magnitude" % k for k in (
    "energy_regen", "energy_max", "boss_heal", "quick_windup", "ring_density", "course_tight",
    "mine_wave", "shower_wave", "bullet_speed", "boss_speed", "boss_invuln", "kill_refund"))
DEFAULT_KEYS = PATTERN_KEYS_DEFAULT + PERK_MAGNITUDE_KEYS

FLOAT_TOL = 1e-6

# 浮点键中实际按整数起作用的强化幅度（加到整数字段上或四舍五入后生效），步长取 1；挂科返点按 round(m×等级) 生效，取 0.5
STEP_OVERRIDE = {
    "perk.energy_max.magnitude": 1.0,
    "perk.boss_heal.magnitude": 1.0,
    "perk.ring_density.magnitude": 1.0,
    "perk.mine_wave.magnitude": 1.0,
    "perk.shower_wave.magnitude": 1.0,
    "perk.kill_refund.magnitude": 0.5,
}


def find_sim(explicit: str | None = None) -> str:
    if explicit:
        return resolve(explicit)
    env = os.environ.get("BALANCE_SIM")
    if env:
        return env
    for c in DEFAULT_SIM_CANDIDATES:
        p = os.path.join(ROOT, c)
        if os.path.isfile(p):
            return p
    raise FileNotFoundError("找不到 sim 可执行文件（先 npm run build:native，或用 --sim / BALANCE_SIM 指定）")


def load_param_table(path: str | None = None, sim: str | None = None) -> dict:
    """返回 sim --dump-params 的 JSON（{config_version, config_hash, count, params:[…]}）。"""
    if path:
        table = read_json(resolve(path))
    else:
        exe = find_sim(sim)
        r = subprocess.run([exe, "--dump-params"], capture_output=True, text=True, check=True)
        table = json.loads(r.stdout)
    if not isinstance(table, dict) or "params" not in table:
        raise ValueError("参数表格式不对：缺少 params")
    if int(table.get("count", len(table["params"]))) != len(table["params"]):
        raise ValueError("参数表 count 与 params 长度不一致")
    for i, p in enumerate(table["params"]):
        if int(p["index"]) != i:
            raise ValueError("参数表下标不连续：%r" % p)
        if not (p["hard_min"] <= p["tune_min"] <= p["tune_max"] <= p["hard_max"]):
            raise ValueError("调参区间不在硬边界内：%s" % p["key"])
    return table


def table_by_key(table: dict) -> dict:
    return {p["key"]: p for p in table["params"]}


def select_keys(table: dict, patterns: Sequence[str] | None) -> list[str]:
    """按白名单选键：元素可以是完整键名或通配（`ring.*`、`perk.*.magnitude`）；None = DEFAULT_KEYS。
    保持参数表顺序；调参区间退化（tune_min == tune_max）的键自动剔除。"""
    by = table_by_key(table)
    pats = list(patterns) if patterns else list(DEFAULT_KEYS)
    out = []
    for p in table["params"]:
        k = p["key"]
        if any(fnmatch.fnmatchcase(k, pat) for pat in pats) and p["tune_max"] > p["tune_min"]:
            out.append(k)
    missing = [pat for pat in pats if not any(fnmatch.fnmatchcase(k, pat) for k in by)]
    if missing:
        raise KeyError("白名单里有参数表中不存在的键：%s" % ", ".join(missing))
    return out


def float_step(info: dict) -> float:
    """浮点键的取整步长：调参区间宽度/10 向下取到 10 的整数次幂（例如 160 → 10，0.3 → 0.01）。"""
    if info["key"] in STEP_OVERRIDE:
        return STEP_OVERRIDE[info["key"]]
    width = float(info["tune_max"]) - float(info["tune_min"])
    return 10.0 ** math.floor(math.log10(width / 10.0))


def _round_half_up(v: float) -> float:
    return math.floor(v + 0.5)


def snap_value(info: dict, v: float) -> float:
    """把值取整到网格并夹回调参区间（不越出硬边界）。"""
    lo, hi = float(info["tune_min"]), float(info["tune_max"])
    if int(info["is_int"]):
        r = _round_half_up(v)
        lo_i, hi_i = math.ceil(lo - FLOAT_TOL), math.floor(hi + FLOAT_TOL)
        return float(min(max(r, lo_i), hi_i))
    step = float_step(info)
    decimals = max(0, -int(math.floor(math.log10(step))) + 1)
    r = round(_round_half_up(v / step) * step, decimals)
    # 夹回区间：以步长为单位向内收（例如 tune_max = 0.449999988 时取 0.44 而不是 0.45，
    # 免得 JSON 里的 0.45 在 double 比较下“超出”服务器端的硬边界 0.449999988）
    if r > hi + FLOAT_TOL * max(1.0, abs(hi)) or r > float(info["hard_max"]):
        r = round(math.floor(hi / step + FLOAT_TOL) * step, decimals)
        while r > hi or r > float(info["hard_max"]):
            r = round(r - step, decimals)
    if r < lo - FLOAT_TOL * max(1.0, abs(lo)) or r < float(info["hard_min"]):
        r = round(math.ceil(lo / step - FLOAT_TOL) * step, decimals)
        while r < lo or r < float(info["hard_min"]):
            r = round(r + step, decimals)
    return float(r)


def same_value(info: dict, a: float, b: float) -> bool:
    if int(info["is_int"]):
        return _round_half_up(a) == _round_half_up(b)
    return abs(float(a) - float(b)) <= 1e-5 * max(1.0, abs(float(a)), abs(float(b)))


def clean_value(info: dict, v: float) -> float | int:
    """写进 JSON 的形式：整数键用 int，浮点键去掉 float32 打印噪声（保留 6 位有效数字）。"""
    if int(info["is_int"]):
        return int(_round_half_up(v))
    return float("%.6g" % float(v))


@dataclass
class SearchSpace:
    table: dict
    keys: list[str]
    base: dict = field(default_factory=dict)  # 当前补丁（键 → 960×720 参考值）；未给的键取默认值
    deadzone: float = 0.0  # 归一化坐标离基线不足 deadzone 时取基线值（让补丁稀疏、可读）

    def __post_init__(self) -> None:
        self.by_key = table_by_key(self.table)
        for k in self.keys:
            if k not in self.by_key:
                raise KeyError("未知参数键：%s" % k)
        for k in self.base:
            if k not in self.by_key:
                raise KeyError("基线补丁里有未知参数键：%s" % k)
        self.infos = [self.by_key[k] for k in self.keys]
        self.lo = np.array([float(i["tune_min"]) for i in self.infos])
        self.hi = np.array([float(i["tune_max"]) for i in self.infos])

    @property
    def dim(self) -> int:
        return len(self.keys)

    def base_value(self, key: str) -> float:
        if key in self.base:
            return float(self.base[key])
        return float(self.by_key[key]["default"])

    def base_values(self) -> dict:
        """基线下全部参数（键 → 值，含不在搜索空间里的键）。"""
        return {p["key"]: self.base_value(p["key"]) for p in self.table["params"]}

    def encode_values(self, values: dict) -> np.ndarray:
        v = np.array([float(values[k]) if k in values else self.base_value(k) for k in self.keys])
        return np.clip((v - self.lo) / (self.hi - self.lo), 0.0, 1.0)

    def x0(self) -> np.ndarray:
        return self.encode_values({k: self.base_value(k) for k in self.keys})

    def decode(self, x: Iterable[float]) -> dict:
        """归一化向量 → {键: 取整后的值}（只含搜索空间里的键）。"""
        x = np.clip(np.asarray(list(x), dtype=float), 0.0, 1.0)
        if x.shape != (self.dim,):
            raise ValueError("向量维数 %s 与搜索空间 %d 不符" % (x.shape, self.dim))
        raw = self.lo + x * (self.hi - self.lo)
        x0 = self.x0() if self.deadzone > 0 else None
        out = {}
        for i, (k, info, v) in enumerate(zip(self.keys, self.infos, raw)):
            b = self.base_value(k)
            half = 0.5 if int(info["is_int"]) else 0.5 * float_step(info)
            if x0 is not None and abs(x[i] - x0[i]) < self.deadzone:
                out[k] = b
            elif abs(v - b) < half and float(info["tune_min"]) - FLOAT_TOL <= b <= float(info["tune_max"]) + FLOAT_TOL:
                out[k] = b
            else:
                out[k] = snap_value(info, float(v))
        return out

    def decoded_x(self, x: Iterable[float]) -> np.ndarray:
        """先解码再编码：正则项按真正会写进补丁的离散值计算。"""
        return self.encode_values(self.decode(x))

    def full_params(self, x: Iterable[float]) -> dict:
        """评估用的完整覆盖：基线补丁 + 搜索键的解码值；只返回与默认值不同的键。"""
        vals = dict(self.base)
        vals.update(self.decode(x))
        out = {}
        for k, v in vals.items():
            info = self.by_key[k]
            if not same_value(info, v, float(info["default"])):
                out[k] = clean_value(info, v)
        return out

    def describe(self) -> list[dict]:
        rows = []
        x0 = self.x0()
        for k, info, xx in zip(self.keys, self.infos, x0):
            rows.append({"key": k, "zh": key_zh(k), "is_int": int(info["is_int"]),
                         "tune": [info["tune_min"], info["tune_max"]], "hard": [info["hard_min"], info["hard_max"]],
                         "default": info["default"], "base": self.base_value(k), "x0": round(float(xx), 4),
                         "step": 1 if int(info["is_int"]) else float_step(info)})
        return rows


def load_base_patch(path: str | None) -> tuple[dict, dict]:
    """读取基线补丁（{version,name,params:[[k,v]…]}）→ (补丁 JSON, {键: 值})。None = 默认配置（v6）。"""
    if not path:
        return {"version": 6, "name": "cfg6 默认规则", "params": []}, {}
    patch = read_json(resolve(path))
    vals = {}
    for kv in patch.get("params", []):
        k, v = kv
        if k in vals:
            raise ValueError("基线补丁键重复：%s" % k)
        vals[str(k)] = float(v)
    return patch, vals


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="打印自动平衡的搜索空间")
    ap.add_argument("--param-table", help="已导出的参数表 JSON（默认现场运行 sim --dump-params）")
    ap.add_argument("--sim", help="sim 可执行文件")
    ap.add_argument("--keys", nargs="*", help="键白名单（可用通配）；不给则用默认 37 键")
    ap.add_argument("--base-patch", help="基线补丁 JSON（默认：默认配置）")
    ap.add_argument("--dump-table", help="把参数表另存到这个路径")
    a = ap.parse_args(argv)
    utf8_stdout()
    table = load_param_table(a.param_table, a.sim)
    if a.dump_table:
        with open(a.dump_table, "w", encoding="utf-8") as f:
            json.dump(table, f, ensure_ascii=False, indent=1)
    _, base = load_base_patch(a.base_patch)
    sp = SearchSpace(table, select_keys(table, a.keys), base)
    print("config_hash=%s 参数总数=%d 搜索维数=%d" % (table.get("config_hash"), len(table["params"]), sp.dim))
    for r in sp.describe():
        print("%-34s %-16s tune=%-22s base=%-8g x0=%.3f step=%g" % (
            r["key"], r["zh"], "%g..%g" % tuple(r["tune"]), r["base"], r["x0"], r["step"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
