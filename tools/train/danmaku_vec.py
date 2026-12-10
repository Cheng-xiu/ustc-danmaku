"""danmaku_vec：C 批量训练环境 danmaku_env 的 ctypes 适配器（契约 §8，任务 E）。

实现 tools/train/vecenv.py 的 VecEnv 协议，可直接给 `python -m tools.train.ppo --env danmaku` 使用。
动态库由 `bash tools/train/env/build.sh` 构建到 build/train-env/；也可用环境变量 DANMAKU_ENV_LIB 指定路径。

用法：
    from tools.train.danmaku_vec import make_env
    env = make_env("student", num_envs=64, seed=1, randomize=1.0, perks=True)
    obs = env.reset(1)
    obs, rew, dones, infos = env.step(actions)   # actions int32 [N, A, H]

环境参数（make_env / DanmakuVecEnv 的关键字参数，也可由 ppo 的 --env-arg key=value 传入）：
    threads       OpenMP 线程数（0 = 运行库默认）
    frame_skip    每次决策推进的 tick 数（默认 6）
    max_ticks     每局截断（默认 7200）
    field         [宽, 高]（默认 [960, 720]）
    students      首波学生数（0 = 配置默认 3）
    perks         是否开强化（默认 False）
    perk_pick     Boss 角色的强化选择："boss_ai"（脚本偏好，默认）或 "first"（自动选第 1 项）
    student_mix   Boss 角色：装了学生对手模型时每名学生每次决策用 NN 的千分比（默认 1000）
    randomize     参数随机化强度 0..1（True = 1.0，False/0 = 默认配置）
    rand_keys     随机化的参数键名列表（默认：四招全部键 + boss/student 移速 + 学生弹速 + 回能）。
                  列表里可写 "@default"，原位展开为上述默认键集（default_rand_key_names，与 C 端
                  default_rand_keys 同规则同顺序），例如 ["@default", "econ.ring.escalation_permille"]。
                  注意 econ.* 不在默认键集里（前缀是 econ. 而非 ring./course./…），要随机化须显式列出
    params        固定参数覆盖：{键: 值} 或 [[键, 值], …]（960x720 参考值，先于随机化写入）
    patch         平衡补丁：补丁 JSON 路径（相对路径以仓库根为准）或已读入的字典 {version, params:[[键,值]…]}。
                  其 params 与 params 合并后按契约 §3.2 顺序写入（默认 -> 补丁/覆盖参数 -> 随机化 -> 缩放场地）；
                  同键时显式 params 优先。注意：本环境不写配置版本号（补丁 version），而版本号只进配置哈希、
                  不影响玩法，所以环境里的配置哈希等于“网页同补丁、版本号未改”的哈希（见 tests/test_patch_params.py）。
    reward        奖励权重覆盖：{字段名: 值}，字段见 tools/train/env/README.md；b_use 可给 4 元列表；
                  另可给 s_approach（接近塑形权重 w，学生角色；不在 C 结构体里，经 dmk_set_shaping 传入）
    shaping_gamma 接近塑形 γΦ' − Φ 的 γ（应等于训练的 gamma；不给则用环境默认 0.99）
    boss_mix      学生角色的脚本 Boss 对手混合：{预设名或 id: 权重}、4 元列表（按 id）或 "default"
                  （= DEFAULT_BOSS_MIX）；不给 = 环境默认（关闭：每局原脚本）。预设见 BOSS_PRESETS
    boss_preset   固定的脚本 Boss 预设（名或 id），等价于只给该预设权重的 boss_mix（评估用）
    opponent      对手模型文件路径（对手角色的 UDNN1）；None = 脚本
    auto_reset    局终自动重置（默认 True）

s_approach / shaping_gamma / boss_mix / boss_preset 需要任务 E2 之后构建的动态库；不给这些参数时也能加载
较早的动态库（例如 student-s1 运行目录里的副本），行为与当时相同（奖励默认值以所加载的动态库为准）。
"""
from __future__ import annotations

import ctypes
import json
import os
import sys
from typing import Any, Dict, Optional, Sequence, Tuple

import numpy as np

from .vecenv import BOSS_HEADS, BOSS_MAX_AGENTS, ROLE_BOSS, ROLE_STUDENT, STUDENT_HEADS, STUDENT_MAX_AGENTS

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MAX_RAND_KEYS = 64
MAX_OVERRIDES = 64


class DmkRewardWeights(ctypes.Structure):
    _fields_ = [
        ("s_alive_tick", ctypes.c_float),
        ("s_hit_boss", ctypes.c_float),
        ("s_hit_taken", ctypes.c_float),
        ("s_knockdown", ctypes.c_float),
        ("s_boss_death", ctypes.c_float),
        ("b_kill", ctypes.c_float),
        ("b_hit_student", ctypes.c_float),
        ("b_hit_taken", ctypes.c_float),
        ("b_death", ctypes.c_float),
        ("b_energy_waste", ctypes.c_float),
        ("b_use", ctypes.c_float * 4),
        ("b_reject", ctypes.c_float),
        ("b_alive_tick", ctypes.c_float),
    ]


class DmkEnvConfig(ctypes.Structure):
    _fields_ = [
        ("role", ctypes.c_int32),
        ("num_envs", ctypes.c_int32),
        ("num_threads", ctypes.c_int32),
        ("frame_skip", ctypes.c_int32),
        ("max_ticks", ctypes.c_int32),
        ("field_w", ctypes.c_float),
        ("field_h", ctypes.c_float),
        ("student_count", ctypes.c_int32),
        ("perks_enabled", ctypes.c_int32),
        ("perk_pick", ctypes.c_int32),
        ("student_mix_permille", ctypes.c_int32),
        ("auto_reset", ctypes.c_int32),
        ("randomize", ctypes.c_float),
        ("rand_key_count", ctypes.c_int32),
        ("rand_keys", ctypes.c_int32 * MAX_RAND_KEYS),
        ("override_count", ctypes.c_int32),
        ("override_index", ctypes.c_int32 * MAX_OVERRIDES),
        ("override_value", ctypes.c_float * MAX_OVERRIDES),
        ("reward", DmkRewardWeights),
    ]


REWARD_FIELDS = tuple(name for name, _ in DmkRewardWeights._fields_)
EXTRA_REWARD_FIELDS = ("s_approach",)  # 不在 C 结构体里的奖励权重（任务 E2）

# 脚本 Boss 强度预设（与 packages/core/ai/boss_ai.h 的 BOSS_AI_PRESET_* 同序）
BOSS_PRESETS = ("script", "skilled", "casual", "novice")
DEFAULT_BOSS_MIX = {"novice": 0.3, "casual": 0.3, "skilled": 0.2, "script": 0.2}

# rand_keys 里的占位符：原位展开为 C 端默认随机化键集（经济 v2 P3）
DEFAULT_RAND_TOKEN = "@default"
_DEFAULT_RAND_PREFIXES = ("ring.", "course.", "mine.", "shower.")
_DEFAULT_RAND_EXACT = ("boss.speed", "student.speed", "student.bullet_speed", "energy.regen_per_sec")

_LIB = None


def default_lib_path() -> str:
    env = os.environ.get("DANMAKU_ENV_LIB")
    if env:
        return env
    name = "danmaku_env.dll" if sys.platform.startswith("win") else "libdanmaku_env.so"
    return os.path.join(ROOT, "build", "train-env", name)


def load_lib(path: Optional[str] = None):
    """加载（并缓存）动态库，声明全部函数签名。"""
    global _LIB
    if _LIB is not None and path is None:
        return _LIB
    p = path or default_lib_path()
    if not os.path.exists(p):
        raise FileNotFoundError("找不到 %s；请先运行 bash tools/train/env/build.sh" % p)
    lib = ctypes.CDLL(p)
    vp, i32, u32, u64 = ctypes.c_void_p, ctypes.c_int32, ctypes.c_uint32, ctypes.c_uint64
    f32p = ctypes.POINTER(ctypes.c_float)
    u8p = ctypes.POINTER(ctypes.c_uint8)
    sig = {
        "dmk_default_config": (None, [ctypes.POINTER(DmkEnvConfig), i32]),
        "dmk_abi_version": (i32, []),
        "dmk_config_size": (i32, []),
        "dmk_create": (vp, [ctypes.POINTER(DmkEnvConfig), ctypes.c_char_p, i32]),
        "dmk_destroy": (None, [vp]),
        "dmk_num_envs": (i32, [vp]),
        "dmk_max_agents": (i32, [vp]),
        "dmk_obs_dim": (i32, [vp]),
        "dmk_logit_count": (i32, [vp]),
        "dmk_feature_version": (i32, []),
        "dmk_reset": (i32, [vp, u64]),
        "dmk_reset_one": (i32, [vp, i32, u64]),
        "dmk_step": (i32, [vp, ctypes.POINTER(ctypes.c_int32)]),
        "dmk_obs": (f32p, [vp]),
        "dmk_alive": (u8p, [vp]),
        "dmk_action_mask": (u8p, [vp]),
        "dmk_rewards": (f32p, [vp]),
        "dmk_dones": (u8p, [vp]),
        "dmk_truncated": (u8p, [vp]),
        "dmk_final_obs": (f32p, [vp]),
        "dmk_final_alive": (u8p, [vp]),
        "dmk_metrics": (f32p, [vp]),
        "dmk_metric_count": (i32, []),
        "dmk_metric_name": (ctypes.c_char_p, [i32]),
        "dmk_set_opponent": (i32, [vp, ctypes.c_char_p, u32, u8p]),
        "dmk_set_env_mix": (i32, [vp, i32, i32]),
        "dmk_param_count": (i32, []),
        "dmk_param_key": (ctypes.c_char_p, [i32]),
        "dmk_param_info": (ctypes.c_float, [i32, i32]),
        "dmk_param_find": (i32, [ctypes.c_char_p]),
        "dmk_gpa_hundredths": (i32, [u32]),
        "dmk_agent_student": (i32, [vp, i32, i32, ctypes.POINTER(i32), ctypes.POINTER(u32)]),
        "dmk_student_debug": (i32, [vp, i32, i32, f32p, ctypes.POINTER(u32)]),
    }
    for name, (res, args) in sig.items():
        fn = getattr(lib, name)
        fn.restype = res
        fn.argtypes = args
    # 任务 E2 附加的函数：较早的动态库没有，缺失时只有用到对应参数才报错
    opt = {
        "dmk_set_boss_mix": (i32, [vp, f32p, i32]),
        "dmk_get_boss_mix": (i32, [vp, f32p]),
        "dmk_env_boss_preset": (i32, [vp, i32]),
        "dmk_boss_preset_count": (i32, []),
        "dmk_boss_preset_name": (ctypes.c_char_p, [i32]),
        "dmk_boss_preset_tuning": (i32, [i32, f32p]),
        "dmk_set_shaping": (i32, [vp, ctypes.c_float, ctypes.c_float]),
        "dmk_get_shaping": (i32, [vp, f32p]),
        "dmk_boss_debug": (i32, [vp, i32, f32p]),
    }
    have = True
    for name, (res, args) in opt.items():
        try:
            fn = getattr(lib, name)
        except AttributeError:
            have = False
            continue
        fn.restype = res
        fn.argtypes = args
    lib.has_e2 = have
    if lib.dmk_abi_version() != 1:
        raise RuntimeError("danmaku_env ABI 版本不符：%d" % lib.dmk_abi_version())
    if lib.dmk_config_size() != ctypes.sizeof(DmkEnvConfig):
        raise RuntimeError("DmkEnvConfig 布局不符：C %d 字节，ctypes %d 字节"
                           % (lib.dmk_config_size(), ctypes.sizeof(DmkEnvConfig)))
    if path is None:
        _LIB = lib
    return lib


def param_index(key, lib=None) -> int:
    lib = lib or load_lib()
    if isinstance(key, (int, np.integer)):
        if not 0 <= int(key) < lib.dmk_param_count():
            raise KeyError("参数下标越界: %r" % (key,))
        return int(key)
    idx = lib.dmk_param_find(str(key).encode("utf-8"))
    if idx < 0:
        raise KeyError("未知参数键: %r" % (key,))
    return int(idx)


def param_table(lib=None) -> Dict[str, Dict[str, float]]:
    """参数表：{键: {index, hard_min, hard_max, tune_min, tune_max, default, is_int}}"""
    lib = lib or load_lib()
    out = {}
    for i in range(lib.dmk_param_count()):
        k = lib.dmk_param_key(i).decode("utf-8")
        f = [lib.dmk_param_info(i, j) for j in range(6)]
        out[k] = dict(index=i, hard_min=f[0], hard_max=f[1], tune_min=f[2], tune_max=f[3], default=f[4],
                      is_int=bool(f[5]))
    return out


def default_rand_key_names(lib=None) -> list:
    """C 端 default_rand_keys（danmaku_env.c）的 Python 复写：按参数表顺序，键名以 ring./course./mine./shower.
    开头或为 boss.speed/student.speed/student.bullet_speed/energy.regen_per_sec，至多 MAX_RAND_KEYS 个。
    econ.* 不匹配（前缀是 econ.），因此默认不随机化。与 C 端一致性由 tests/test_econ_train.py 逐位对照。"""
    lib = lib or load_lib()
    out = []
    for i in range(lib.dmk_param_count()):
        k = lib.dmk_param_key(i).decode("utf-8")
        if k.startswith(_DEFAULT_RAND_PREFIXES) or k in _DEFAULT_RAND_EXACT:
            out.append(k)
            if len(out) >= MAX_RAND_KEYS:
                break
    return out


def expand_rand_keys(rand_keys, lib=None) -> list:
    """把 rand_keys 里的 "@default" 原位展开；其余元素原样保留。"""
    out = []
    for k in rand_keys:
        if isinstance(k, str) and k == DEFAULT_RAND_TOKEN:
            out.extend(default_rand_key_names(lib))
        else:
            out.append(k)
    return out


def preset_index(key) -> int:
    """预设名或 id -> id"""
    if isinstance(key, (int, np.integer)) and 0 <= int(key) < len(BOSS_PRESETS):
        return int(key)
    if isinstance(key, str) and key in BOSS_PRESETS:
        return BOSS_PRESETS.index(key)
    if isinstance(key, str) and key.isdigit() and 0 <= int(key) < len(BOSS_PRESETS):
        return int(key)
    raise KeyError("未知 Boss 预设: %r（可用：%s）" % (key, ", ".join(BOSS_PRESETS)))


def boss_mix_weights(boss_mix=None, boss_preset=None) -> Optional[np.ndarray]:
    """把 boss_mix / boss_preset 参数规范成 float32 [预设数] 权重；两者都没给返回 None。"""
    if boss_mix is not None and boss_preset is not None:
        raise ValueError("boss_mix 与 boss_preset 只能给一个")
    n = len(BOSS_PRESETS)
    if boss_preset is not None:
        w = np.zeros(n, np.float32)
        w[preset_index(boss_preset)] = 1.0
        return w
    if boss_mix is None:
        return None
    if isinstance(boss_mix, str):
        if boss_mix == "default":
            boss_mix = DEFAULT_BOSS_MIX
        elif boss_mix == "off":
            boss_mix = {}
        else:
            raise ValueError("boss_mix 字符串只能是 default 或 off")
    w = np.zeros(n, np.float32)
    if isinstance(boss_mix, dict):
        for k, v in boss_mix.items():
            w[preset_index(k)] = float(v)
    else:
        vals = [float(x) for x in boss_mix]
        if len(vals) > n:
            raise ValueError("boss_mix 至多 %d 个权重" % n)
        w[:len(vals)] = vals
    if not np.all(np.isfinite(w)) or (w < 0).any():
        raise ValueError("boss_mix 权重必须非负且有限：%r" % (boss_mix,))
    return w


def load_patch_pairs(patch) -> list:
    """读补丁（路径或字典）并返回 [(键, 值)…]；路径相对仓库根。补丁文件为 UTF-8 JSON。"""
    if patch is None:
        return []
    if isinstance(patch, (str, os.PathLike)):
        path = os.fspath(patch)
        if not os.path.isabs(path):
            path = os.path.join(ROOT, path)
        with open(path, "r", encoding="utf-8") as f:
            patch = json.load(f)
    if not isinstance(patch, dict) or "params" not in patch:
        raise ValueError("补丁必须是含 params 的对象")
    return list(_pairs(patch["params"]))


def merge_params(patch, params) -> list:
    """补丁参数在前、显式 params 在后；同键以后者为准（保持首次出现的位置）。"""
    out: Dict[Any, float] = {}
    for k, v in list(load_patch_pairs(patch)) + list(_pairs(params)):
        out[k] = v
    return list(out.items())


def _pairs(params) -> Sequence[Tuple[Any, float]]:
    if params is None:
        return []
    if isinstance(params, dict):
        return list(params.items())
    return [tuple(p) for p in params]


class DanmakuVecEnv:
    """VecEnv 协议实现（见 tools/train/vecenv.py）。"""

    supports_env_mask = True

    def __init__(self, role: str, num_envs: int, seed: int = 0, threads: int = 0, frame_skip: int = 6,
                 max_ticks: int = 7200, field: Sequence[float] = (960, 720), students: int = 0,
                 perks: bool = False, perk_pick: str = "boss_ai", student_mix: int = 1000, randomize=0.0,
                 rand_keys: Optional[Sequence[Any]] = None, params=None, reward: Optional[Dict[str, Any]] = None,
                 opponent: Optional[str] = None, auto_reset: bool = True, lib_path: Optional[str] = None,
                 boss_mix=None, boss_preset=None, shaping_gamma: Optional[float] = None, patch=None):
        if role not in (ROLE_STUDENT, ROLE_BOSS):
            raise ValueError("role 必须是 student 或 boss：%r" % (role,))
        self._lib = lib = load_lib(lib_path)
        self.role = role
        self.num_envs = int(num_envs)
        cfg = DmkEnvConfig()
        lib.dmk_default_config(ctypes.byref(cfg), 0 if role == ROLE_STUDENT else 1)
        cfg.num_envs = self.num_envs
        cfg.num_threads = int(threads)
        cfg.frame_skip = int(frame_skip)
        cfg.max_ticks = int(max_ticks)
        cfg.field_w, cfg.field_h = float(field[0]), float(field[1])
        cfg.student_count = int(students)
        cfg.perks_enabled = 1 if perks else 0
        if perk_pick not in ("boss_ai", "first"):
            raise ValueError("perk_pick 必须是 boss_ai 或 first")
        cfg.perk_pick = 1 if perk_pick == "boss_ai" else 0
        cfg.student_mix_permille = int(student_mix)
        cfg.auto_reset = 1 if auto_reset else 0
        cfg.randomize = float(1.0 if randomize is True else (0.0 if randomize is False else randomize))
        if rand_keys is None:
            cfg.rand_key_count = -1
        else:
            keys = [param_index(k, lib) for k in expand_rand_keys(rand_keys, lib)]
            if len(keys) > MAX_RAND_KEYS:
                raise ValueError("rand_keys 至多 %d 个" % MAX_RAND_KEYS)
            cfg.rand_key_count = len(keys)
            for i, k in enumerate(keys):
                cfg.rand_keys[i] = k
        pairs = merge_params(patch, params)
        if len(pairs) > MAX_OVERRIDES:
            raise ValueError("params 至多 %d 项" % MAX_OVERRIDES)
        cfg.override_count = len(pairs)
        for i, (k, v) in enumerate(pairs):
            cfg.override_index[i] = param_index(k, lib)
            cfg.override_value[i] = float(v)
        approach_w = None
        for k, v in (reward or {}).items():
            if k == "s_approach":
                approach_w = float(v)
            elif k == "b_use":
                vals = list(v)
                if len(vals) != 4:
                    raise ValueError("reward.b_use 需要 4 个值")
                for i in range(4):
                    cfg.reward.b_use[i] = float(vals[i])
            elif k.startswith("b_use_"):
                names = ("ring", "course", "mine", "shower")
                cfg.reward.b_use[names.index(k[6:])] = float(v)
            elif k in REWARD_FIELDS:
                setattr(cfg.reward, k, float(v))
            else:
                raise KeyError("未知奖励权重: %r（可用：%s）" % (k, ", ".join(REWARD_FIELDS + EXTRA_REWARD_FIELDS)))
        mix_w = boss_mix_weights(boss_mix, boss_preset)
        if mix_w is not None and role != ROLE_STUDENT:
            raise ValueError("boss_mix / boss_preset 只用于学生角色（Boss 角色里 Boss 由外部策略控制）")
        if (mix_w is not None or approach_w is not None or shaping_gamma is not None) and not lib.has_e2:
            raise RuntimeError("动态库 %s 没有任务 E2 的接口（boss_mix / s_approach / shaping_gamma）；"
                               "请先运行 bash tools/train/env/build.sh" % (lib_path or default_lib_path()))
        self.config = cfg
        err = ctypes.create_string_buffer(256)
        self._h = lib.dmk_create(ctypes.byref(cfg), err, 256)
        if not self._h:
            raise ValueError("dmk_create 失败：%s" % err.value.decode("utf-8", "replace"))
        f32p = ctypes.POINTER(ctypes.c_float)
        if mix_w is not None:
            self._mix_keep = np.ascontiguousarray(mix_w, np.float32)
            if not lib.dmk_set_boss_mix(self._h, self._mix_keep.ctypes.data_as(f32p), len(self._mix_keep)):
                lib.dmk_destroy(self._h)
                self._h = None
                raise ValueError("dmk_set_boss_mix 拒绝了权重 %r" % (mix_w.tolist(),))
        if approach_w is not None or shaping_gamma is not None:
            cur = (ctypes.c_float * 2)()
            lib.dmk_get_shaping(self._h, cur)
            w_new = cur[0] if approach_w is None else approach_w
            g_new = cur[1] if shaping_gamma is None else float(shaping_gamma)
            if not lib.dmk_set_shaping(self._h, ctypes.c_float(w_new), ctypes.c_float(g_new)):
                lib.dmk_destroy(self._h)
                self._h = None
                raise ValueError("dmk_set_shaping 拒绝了 s_approach=%r shaping_gamma=%r（gamma 需在 (0,1]，"
                                 "Boss 角色只能为 0）" % (w_new, g_new))
        self.max_agents = lib.dmk_max_agents(self._h)
        self.obs_dim = lib.dmk_obs_dim(self._h)
        self.head_dims = STUDENT_HEADS if role == ROLE_STUDENT else BOSS_HEADS
        self.feature_version = int(lib.dmk_feature_version())
        self.metric_names = tuple(lib.dmk_metric_name(i).decode("utf-8") for i in range(lib.dmk_metric_count()))
        assert self.max_agents == (STUDENT_MAX_AGENTS if role == ROLE_STUDENT else BOSS_MAX_AGENTS)
        self._L = int(lib.dmk_logit_count(self._h))
        assert self._L == sum(self.head_dims)
        N, A, D, L, M = self.num_envs, self.max_agents, self.obs_dim, self._L, len(self.metric_names)
        view = np.ctypeslib.as_array
        self._v_obs = view(lib.dmk_obs(self._h), shape=(N, A, D))
        self._v_alive = view(lib.dmk_alive(self._h), shape=(N, A))
        self._v_mask = view(lib.dmk_action_mask(self._h), shape=(N, A, L))
        self._v_rew = view(lib.dmk_rewards(self._h), shape=(N, A))
        self._v_done = view(lib.dmk_dones(self._h), shape=(N,))
        self._v_trunc = view(lib.dmk_truncated(self._h), shape=(N,))
        self._v_fobs = view(lib.dmk_final_obs(self._h), shape=(N, A, D))
        self._v_falive = view(lib.dmk_final_alive(self._h), shape=(N, A))
        self._v_metrics = view(lib.dmk_metrics(self._h), shape=(N, M))
        self._act = np.zeros((N, A, len(self.head_dims)), np.int32)
        self._alive = np.zeros((N, A), bool)
        self._mask = None
        if opponent:
            with open(opponent, "rb") as f:
                self.set_opponent(f.read())
        self.reset(seed)

    # ------------------------------------------------------------ 协议
    def _snapshot(self) -> np.ndarray:
        self._alive = self._v_alive.astype(bool)
        self._mask = self._v_mask.astype(bool) if self.role == ROLE_BOSS else None
        return self._v_obs.copy()

    def reset(self, seed: int) -> np.ndarray:
        if not self._lib.dmk_reset(self._h, ctypes.c_uint64(int(seed) & 0xFFFFFFFFFFFFFFFF)):
            raise RuntimeError("dmk_reset 失败")
        return self._snapshot()

    def step(self, actions: np.ndarray):
        a = np.asarray(actions)
        expect = (self.num_envs, self.max_agents, len(self.head_dims))
        if a.shape != expect:
            raise ValueError("actions 形状应为 %s，实际 %s" % (expect, a.shape))
        np.copyto(self._act, a, casting="unsafe")
        self._lib.dmk_step(self._h, self._act.ctypes.data_as(ctypes.POINTER(ctypes.c_int32)))
        rew = self._v_rew.copy()
        dones = self._v_done.astype(bool)
        infos: Dict[str, Any] = {"truncated": self._v_trunc.astype(bool)}
        if dones.any():
            infos["final_obs"] = self._v_fobs.copy()
            infos["final_alive"] = self._v_falive.astype(bool)
            m = self._v_metrics.copy()
            infos["metrics"] = {k: m[:, j] for j, k in enumerate(self.metric_names)}
        obs = self._snapshot()
        return obs, rew, dones, infos

    def alive_mask(self) -> np.ndarray:
        return self._alive.copy()

    def action_mask(self) -> Optional[np.ndarray]:
        return None if self._mask is None else self._mask.copy()

    def set_opponent(self, model: Optional[bytes], env_mask: Optional[np.ndarray] = None) -> None:
        mask_ptr = None
        if env_mask is not None:
            m = np.ascontiguousarray(np.asarray(env_mask, bool).astype(np.uint8))
            if m.shape != (self.num_envs,):
                raise ValueError("env_mask 形状应为 (%d,)" % self.num_envs)
            self._mask_keep = m
            mask_ptr = m.ctypes.data_as(ctypes.POINTER(ctypes.c_uint8))
        if model is None:
            ok = self._lib.dmk_set_opponent(self._h, None, 0, mask_ptr)
        else:
            data = bytes(model)
            ok = self._lib.dmk_set_opponent(self._h, data, len(data), mask_ptr)
        if not ok:
            raise ValueError("对手模型被拒绝（UDNN1 校验失败、角色不是对手角色，或模型表已满）")

    def shaping(self) -> Optional[Tuple[float, float]]:
        """当前接近塑形 (approach_w, gamma)；动态库较早（无此接口）时返回 None。"""
        if not self._lib.has_e2:
            return None
        cur = (ctypes.c_float * 2)()
        self._lib.dmk_get_shaping(self._h, cur)
        return float(cur[0]), float(cur[1])

    def boss_mix(self) -> Optional[np.ndarray]:
        """当前对手混合权重 [预设数]（关闭时全 0）；动态库较早时返回 None。"""
        if not self._lib.has_e2:
            return None
        out = np.zeros(len(BOSS_PRESETS), np.float32)
        self._lib.dmk_get_boss_mix(self._h, out.ctypes.data_as(ctypes.POINTER(ctypes.c_float)))
        return out

    def set_boss_mix(self, boss_mix=None, boss_preset=None) -> None:
        """运行中改对手混合（下一局起生效；要立即生效请再 reset）。两者都不给 = 关闭。"""
        if not self._lib.has_e2:
            raise RuntimeError("动态库没有 dmk_set_boss_mix")
        w = boss_mix_weights(boss_mix, boss_preset)
        w = np.zeros(len(BOSS_PRESETS), np.float32) if w is None else w
        self._mix_keep = np.ascontiguousarray(w, np.float32)
        if not self._lib.dmk_set_boss_mix(self._h, self._mix_keep.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                                          len(self._mix_keep)):
            raise ValueError("dmk_set_boss_mix 拒绝了权重 %r" % (w.tolist(),))

    def env_boss_preset(self, index: int) -> int:
        """第 index 个环境当前对局的 Boss 预设 id（-1 = 对手模型）"""
        return int(self._lib.dmk_env_boss_preset(self._h, int(index)))

    def set_env_mix(self, index: int, mix_permille: int) -> None:
        if not self._lib.dmk_set_env_mix(self._h, int(index), int(mix_permille)):
            raise ValueError("set_env_mix 参数非法")

    def close(self) -> None:
        if getattr(self, "_h", None):
            self._lib.dmk_destroy(self._h)
            self._h = None

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass


def make_env(role: str, num_envs: int, seed: int, **env_args) -> DanmakuVecEnv:
    """ppo.py 的环境工厂：make_env(role, num_envs, seed, **env_args) -> VecEnv"""
    return DanmakuVecEnv(role, num_envs, seed=seed, **env_args)
