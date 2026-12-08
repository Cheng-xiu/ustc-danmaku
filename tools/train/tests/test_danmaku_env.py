"""C 批量训练环境 danmaku_env 与评估器 danmaku_eval 的测试（契约 §8，任务 E）。

需要先构建：bash tools/train/env/build.sh（产物 build/train-env/）。
运行：.venv/Scripts/python.exe -m unittest tools.train.tests.test_danmaku_env
"""
import ctypes
import json
import os
import subprocess
import sys
import tempfile
import unittest

import numpy as np

from tools.train import udnn
from tools.train.danmaku_vec import (BOSS_PRESETS, DEFAULT_BOSS_MIX, ROOT, DanmakuVecEnv, default_lib_path, load_lib,
                                     make_env, param_table)
from tools.train.vecenv import check_vecenv

EVAL_EXE = os.path.join(ROOT, "build", "train-env", "danmaku_eval.exe" if sys.platform.startswith("win") else "danmaku_eval")
HAVE_LIB = os.path.exists(default_lib_path())

STUDENT_DIM, BOSS_DIM = 140, 232


def random_actions(env, rng):
    a = np.zeros((env.num_envs, env.max_agents, len(env.head_dims)), np.int32)
    mask = env.action_mask()
    off = 0
    for h, d in enumerate(env.head_dims):
        if mask is None:
            a[..., h] = rng.randint(0, d, size=a.shape[:2])
        else:
            for i in range(env.num_envs):
                for k in range(env.max_agents):
                    allowed = np.nonzero(mask[i, k, off:off + d])[0]
                    a[i, k, h] = rng.choice(allowed)
        off += d
    return a


def rollout(env, seed, steps, act_seed=0):
    """固定动作序列（由 act_seed 决定）跑 steps 步，返回全部输出的拼接。"""
    rng = np.random.RandomState(act_seed)
    obs = [env.reset(seed)]
    alive = [env.alive_mask()]
    rews, dones, finals = [], [], []
    for _ in range(steps):
        o, r, d, inf = env.step(random_actions(env, rng))
        obs.append(o)
        alive.append(env.alive_mask())
        rews.append(r)
        dones.append(d)
        if d.any():
            finals.append(inf["final_obs"][d])
    return (np.stack(obs), np.stack(alive), np.stack(rews), np.stack(dones),
            np.concatenate(finals) if finals else np.zeros((0,)))


def model_bytes(role, seed, hidden=(32,)):
    heads = (9,) if role == 0 else (9, 5, 16)
    dim = STUDENT_DIM if role == 0 else BOSS_DIM
    return udnn.pack_udnn(udnn.random_model(role, dim, list(hidden), list(heads), seed))


@unittest.skipUnless(HAVE_LIB, "需要先运行 bash tools/train/env/build.sh")
class DanmakuEnvTests(unittest.TestCase):
    def test_check_vecenv_both_roles(self):
        for role in ("student", "boss"):
            for kw in ({}, {"randomize": 1.0, "perks": True}):
                env = make_env(role, 4, 1, **kw)
                try:
                    self.assertEqual(env.obs_dim, STUDENT_DIM if role == "student" else BOSS_DIM)
                    self.assertTrue(env.supports_env_mask)
                    self.assertEqual(env.feature_version, 1)
                    check_vecenv(env, seed=7, steps=120)
                finally:
                    env.close()
        # 带 NN 对手（句柄）
        env = make_env("student", 3, 1, perks=True)
        env.set_opponent(model_bytes(1, 5))
        check_vecenv(env, seed=2, steps=60)
        env.close()
        env = make_env("boss", 3, 1, student_mix=600)
        env.set_opponent(model_bytes(0, 6))
        check_vecenv(env, seed=2, steps=60)
        env.close()

    def test_determinism_and_thread_independence(self):
        for role in ("student", "boss"):
            ref = None
            for threads in (1, 8, 0):
                env = make_env(role, 6, 0, threads=threads, randomize=1.0, perks=True, max_ticks=1200)
                if role == "boss":
                    env.set_opponent(model_bytes(0, 11), env_mask=np.array([1, 0, 1, 0, 1, 0], bool))
                out = rollout(env, 123, 260, act_seed=4)
                env.close()
                if ref is None:
                    ref = out
                    self.assertTrue(out[3].any(), "%s：应至少有一局结束" % role)
                else:
                    for a, b in zip(ref, out):
                        self.assertEqual(a.tobytes(), b.tobytes(), "%s threads=%d 不一致" % (role, threads))
            # 同一实例重复 reset 同种子也一致；不同种子不同
            env = make_env(role, 6, 0, randomize=1.0)
            a = rollout(env, 5, 50, 1)
            b = rollout(env, 5, 50, 1)
            c = rollout(env, 6, 50, 1)
            env.close()
            self.assertEqual(a[0].tobytes(), b[0].tobytes())
            self.assertEqual(a[2].tobytes(), b[2].tobytes())
            self.assertNotEqual(a[0].tobytes(), c[0].tobytes())

    def test_env_independence_per_env_opponent(self):
        """逐环境对手：env 0 用脚本时的轨迹与“全部脚本”的同下标环境逐位相同。"""
        e1 = make_env("student", 2, 0, max_ticks=900)
        e2 = make_env("student", 2, 0, max_ticks=900)
        e2.set_opponent(model_bytes(1, 3), env_mask=np.array([False, True]))
        r1 = rollout(e1, 9, 120, 2)
        r2 = rollout(e2, 9, 120, 2)
        self.assertEqual(r1[0][:, 0].tobytes(), r2[0][:, 0].tobytes())
        self.assertEqual(r1[2][:, 0].tobytes(), r2[2][:, 0].tobytes())
        self.assertNotEqual(r1[0][:, 1].tobytes(), r2[0][:, 1].tobytes())
        with self.assertRaises(ValueError):
            e2.set_opponent(model_bytes(0, 3))  # 学生角色的对手必须是 Boss 模型
        with self.assertRaises(ValueError):
            e2.set_opponent(b"UDNN" + b"\0" * 80)
        e2.set_opponent(None)  # 回到脚本
        r3 = rollout(e2, 9, 120, 2)
        self.assertEqual(r1[0].tobytes(), r3[0].tobytes())
        e1.close()
        e2.close()

    def test_auto_reset_and_truncation(self):
        env = make_env("student", 3, 0, max_ticks=120)
        env.reset(1)
        rng = np.random.RandomState(0)
        for k in range(20):
            obs, r, d, inf = env.step(random_actions(env, rng))
            if k < 19:
                self.assertFalse(d.any())
        self.assertTrue(d.all() and inf["truncated"].all())
        self.assertTrue(inf["final_alive"].any(axis=1).all())
        self.assertTrue((inf["metrics"]["ticks"] == 120).all())
        self.assertTrue((inf["metrics"]["truncated"] == 1).all())
        # 新一局：存活槽有效、观测与终局观测不同
        self.assertTrue(env.alive_mask().any(axis=1).all())
        self.assertFalse(np.array_equal(obs, inf["final_obs"]))
        env.close()
        # Boss 角色随机动作对脚本学生很快死亡：terminated（非截断）且自动开新局
        env = make_env("boss", 4, 0, max_ticks=20000)
        env.reset(3)
        rng = np.random.RandomState(1)
        ends = 0
        for _ in range(800):
            obs, r, d, inf = env.step(random_actions(env, rng))
            if d.any():
                ends += int(d.sum())
                self.assertFalse(inf["truncated"][d].any())
                self.assertTrue((inf["metrics"]["boss_dead"][d] == 1).all())
                self.assertTrue((obs[d, 0, 2] == 1.0).all(), "新局 Boss 满血")
                self.assertTrue(env.alive_mask()[d].all())
        self.assertGreater(ends, 0)
        env.close()

    def test_action_mask(self):
        env = make_env("student", 2, 0)
        self.assertIsNone(env.action_mask())
        env.close()
        env = make_env("boss", 3, 0)
        m = env.action_mask()
        self.assertEqual(m.shape, (3, 1, 30))
        self.assertTrue(m[..., :9].all() and m[..., 14:].all())
        # 开局能量 60：桃李苑 25、课表 50、金矿 20 可出，淋浴 100 不可
        np.testing.assert_array_equal(m[:, 0, 9:14], np.tile([True, True, True, True, False], (3, 1)))
        # 出一招后进入忙碌：四招都不可用
        a = np.zeros((3, 1, 3), np.int32)
        a[:, 0, 0] = 8
        a[:, 0, 1] = 1  # 桃李苑
        a[:, 0, 2] = 4  # 朝下
        env.step(a)
        m2 = env.action_mask()
        self.assertTrue(m2[:, 0, 9].all())
        self.assertFalse(m2[:, 0, 10:14].any())
        env.close()

    def test_reward_signs(self):
        z = dict(s_alive_tick=0, s_hit_boss=0, s_hit_taken=0, s_knockdown=0, s_boss_death=0, s_approach=0)
        # 学生：只奖存活 tick -> 每个存活槽每步 0..6，且存活槽大多恰为 6
        env = make_env("student", 4, 0, reward=dict(z, s_alive_tick=1.0))
        rng = np.random.RandomState(0)
        env.reset(0)
        full = 0
        for _ in range(100):
            alive = env.alive_mask()
            _, r, _, _ = env.step(random_actions(env, rng))
            self.assertTrue((r >= 0).all() and (r <= 6).all())
            self.assertTrue((r[~alive] == 0).all())
            full += int((r[alive] == 6).sum())
        self.assertGreater(full, 0)
        env.close()
        # 学生：只罚被击中/击倒 -> 奖励 <= 0 且出现负值
        env = make_env("student", 8, 0, reward=dict(z, s_hit_taken=-1.0, s_knockdown=-2.0))
        tot = rollout(env, 0, 300)[2]
        self.assertTrue((tot <= 0).all() and (tot < 0).any())
        env.close()
        # 学生：只奖命中 Boss -> >= 0 且出现正值
        env = make_env("student", 8, 0, reward=dict(z, s_hit_boss=1.0), max_ticks=20000)
        tot = rollout(env, 0, 600)[2]
        self.assertTrue((tot >= 0).all())
        env.close()

        zb = dict(b_kill=0, b_hit_student=0, b_hit_taken=0, b_death=0, b_energy_waste=0, b_use=[0, 0, 0, 0],
                  b_reject=0, b_alive_tick=0)
        # Boss：只奖击倒，一局奖励之和等于击倒数
        env = make_env("boss", 4, 0, reward=dict(zb, b_kill=1.0), max_ticks=3000)
        env.reset(0)
        rng = np.random.RandomState(2)
        acc = np.zeros(4)
        checked = 0
        for _ in range(600):
            _, r, d, inf = env.step(random_actions(env, rng))
            self.assertTrue((r >= 0).all())
            acc += r[:, 0]
            for i in np.nonzero(d)[0]:
                self.assertAlmostEqual(acc[i], inf["metrics"]["kills"][i], places=3)
                acc[i] = 0
                checked += 1
        self.assertGreater(checked, 0)
        env.close()
        # Boss：只罚死亡 -> 恰在 terminated 的步上为 -1
        env = make_env("boss", 4, 0, reward=dict(zb, b_death=-1.0), max_ticks=20000)
        env.reset(0)
        rng = np.random.RandomState(3)
        deaths = 0
        for _ in range(500):
            _, r, d, inf = env.step(random_actions(env, rng))
            term = d & ~inf["truncated"]
            np.testing.assert_array_equal(r[:, 0], np.where(term, -1.0, 0.0).astype(np.float32))
            deaths += int(term.sum())
        self.assertGreater(deaths, 0)
        env.close()
        # Boss：从不出招 -> 能量满后每 tick 受能量浪费惩罚
        env = make_env("boss", 2, 0, reward=dict(zb, b_energy_waste=-1.0), params={"boss.hp": 20})
        env.reset(0)
        a = np.zeros((2, 1, 3), np.int32)
        a[..., 0] = 8
        seen = []
        for _ in range(100):
            _, r, _, _ = env.step(a)
            seen.append(r[:, 0].copy())
        seen = np.array(seen)
        self.assertTrue((seen <= 0).all())
        self.assertTrue((seen[-10:] == -6).all())  # 60 能量 + 10/s，约 4 s 后满
        env.close()
        # Boss：偏爱桃李苑（人格）-> 每次被接受 +1
        env = make_env("boss", 2, 0, reward=dict(zb, b_use=[1, 0, 0, 0]))
        env.reset(0)
        a = np.zeros((2, 1, 3), np.int32)
        a[..., 0], a[..., 1], a[..., 2] = 8, 1, 4
        _, r, _, _ = env.step(a)
        np.testing.assert_array_equal(r[:, 0], [1.0, 1.0])
        env.close()

    def test_agent_slot_lifetime_and_spawn_control(self):
        """学生角色存活槽语义：同一智能体槽不跨命（相邻两个决策点都存活则学生 ID 相同）；
        刚死去学生的槽在下一决策点为空；新出生学生在第一次被报告前没有被外部策略以外的控制移动
        （回归：修复前块内新出生学生由核心脚本或该下标旧动作移动，见验证报告）。"""
        N = 8
        env = make_env("student", N, 0, perks=True, max_ticks=7200)
        lib = env._lib
        widx, sid = ctypes.c_int32(), ctypes.c_uint32()
        xy = (ctypes.c_float * 4)()

        def agent_map():
            m = {}
            for e in range(N):
                for a in range(8):
                    if lib.dmk_agent_student(env._h, e, a, ctypes.byref(widx), ctypes.byref(sid)):
                        m[(e, a)] = (widx.value, sid.value)
            return m

        def world_students(e):
            out = {}
            for k in range(8):
                alive = lib.dmk_student_debug(env._h, e, k, xy, ctypes.byref(sid))
                if alive == 1:
                    out[sid.value] = (k, tuple(xy))
            return out

        obs = env.reset(5)
        rng = np.random.RandomState(3)
        prev = agent_map()
        seen = [set() for _ in range(N)]
        new_checked = lifetimes = dead_cleared = 0
        for _ in range(1500):
            for e in range(N):
                for s_id, (k, p) in world_students(e).items():
                    if s_id in seen[e]:
                        continue
                    seen[e].add(s_id)
                    # 新学生第一次出现：上一 tick 没有位移（出生帧 prev = 出生位置，之后只能站住）
                    self.assertEqual((p[0], p[1]), (p[2], p[3]), "env %d 新学生 %d 首次报告前被移动" % (e, s_id))
                    new_checked += 1
            # 映射与观测一致：观测第 0 维 = 2x/960 - 1
            for (e, a), (k, s_id) in prev.items():
                st = world_students(e)
                self.assertIn(s_id, st)
                self.assertAlmostEqual(float(obs[e, a, 0]), 2 * st[s_id][1][0] / 960 - 1, places=5)
            obs, r, d, inf = env.step(random_actions(env, rng))
            cur = agent_map()
            for e in range(N):
                if d[e]:
                    seen[e] = set()
                    continue
                for a in range(8):
                    if (e, a) in prev and (e, a) in cur:
                        # 同一槽不跨命：相邻两个决策点都报告的槽必须是同一名学生；
                        # 因此刚死去学生的槽在下一决策点一定为空（新学生不会立刻填进去）
                        self.assertEqual(prev[(e, a)][1], cur[(e, a)][1], "env %d 槽 %d 跨命" % (e, a))
                        lifetimes += 1
                    elif (e, a) in prev:
                        dead_cleared += 1
            prev = cur
        env.close()
        self.assertGreater(new_checked, 50)
        self.assertGreater(dead_cleared, 20)
        self.assertGreater(lifetimes, 1000)

    def test_student_override_moves(self):
        env = make_env("student", 2, 0)
        obs0 = env.reset(4)
        alive = env.alive_mask()
        a = np.full((2, 8, 1), 8, np.int32)  # 停
        obs1, _, _, _ = env.step(a)
        np.testing.assert_array_equal(obs1[alive][:, :2], obs0[alive][:, :2])
        a[:] = 0  # 向右（+x）
        obs2, _, _, _ = env.step(a)
        al = env.alive_mask() & alive
        dx = obs2[al][:, 0] - obs1[al][:, 0]
        self.assertTrue((dx > 0).all())
        # 6 tick x 150 px/s / 60 = 15 px -> 归一化 2*15/960
        np.testing.assert_allclose(dx, 2 * 15 / 960, rtol=1e-3)
        env.close()

    def test_randomization_changes_config_block(self):
        tab = param_table()
        env0 = make_env("boss", 8, 0, randomize=0.0)
        env1 = make_env("boss", 8, 0, randomize=1.0)
        o0 = env0.reset(1)
        o1 = env1.reset(1)
        cond0, cond1 = o0[:, 0, 216:232], o1[:, 0, 216:232]
        self.assertTrue((cond0 == cond0[0]).all())  # 不随机化：各环境条件块相同
        self.assertGreater(len({c.tobytes() for c in cond1}), 4)
        self.assertTrue((np.abs(cond1) <= 1).all())
        # 只随机化 ring.cost：条件块只有对应维度变化
        env2 = make_env("boss", 8, 0, randomize=1.0, rand_keys=["ring.cost"])
        c2 = env2.reset(1)[:, 0, 216:232]
        diff = (c2 != cond0).any(axis=0)
        self.assertEqual(np.nonzero(diff)[0].tolist(), [4])  # 条件块第 4 维 = ring.cost
        # 固定覆盖
        env3 = make_env("boss", 2, 0, params={"ring.cost": tab["ring.cost"]["tune_max"]})
        c3 = env3.reset(1)[:, 0, 216 + 4]
        np.testing.assert_allclose(c3, 1.0)
        with self.assertRaises(ValueError):
            make_env("boss", 1, 0, params={"ring.cost": 1000})
        for e in (env0, env1, env2, env3):
            e.close()

    @unittest.skipUnless(os.path.exists(EVAL_EXE), "需要 danmaku_eval")
    def test_evaluator_json(self):
        with tempfile.TemporaryDirectory() as td:
            sm = os.path.join(td, "s.udnn")
            bm = os.path.join(td, "b.udnn")
            with open(sm, "wb") as f:
                f.write(model_bytes(0, 21))
            with open(bm, "wb") as f:
                f.write(model_bytes(1, 22))
            spec = {
                "params": [["ring.cost", 30], ["boss.hp", 8]],
                "boss": {"kind": "model", "model": bm},
                "student_tiers": [{"name": "t0", "model": None, "mix": 0},
                                  {"name": "t2", "model": sm, "mix": 700}],
                "seeds": [1, 2, 3, 4],
                "max_ticks": 1800,
                "perks": True,
            }
            inp = os.path.join(td, "in.json")
            out = os.path.join(td, "out.json")
            with open(inp, "w", encoding="utf-8") as f:
                json.dump(spec, f)
            p = subprocess.run([EVAL_EXE, inp, "-o", out], capture_output=True, text=True, timeout=300)
            self.assertEqual(p.returncode, 0, p.stderr)
            with open(out, encoding="utf-8") as f:
                d = json.load(f)
            self.assertEqual(d["overall"]["games"], 8)
            self.assertEqual([t["name"] for t in d["tiers"]], ["t0", "t2"])
            self.assertEqual(d["tiers"][1]["student_policy"], "nn")
            self.assertEqual(d["tiers"][1]["mix_permille"], 700)
            self.assertNotEqual(d["tiers"][0]["config_hash"], d["tiers"][1]["config_hash"])
            for t in d["tiers"]:
                m = t["metrics"]
                self.assertEqual(m["games"], 4)
                for k in ("mean", "median", "p10", "p90"):
                    self.assertIn(k, m["boss_survival_ticks"])
                self.assertEqual(set(m["patterns"]), {"ring", "course", "mine", "shower"})
                shares = [m["patterns"][p]["use_share"] for p in m["patterns"]]
                self.assertTrue(abs(sum(shares) - 1) < 1e-6 or sum(shares) == 0)
                for g in t["games"]:
                    n = g["kills"]
                    self.assertAlmostEqual(g["gpa"], (430 * n // (n + 20)) / 100.0)
                    self.assertTrue(g["ticks"] <= 1800)
            # 坏输入：非 0 退出
            with open(inp, "w", encoding="utf-8") as f:
                f.write('{"seeds": []}')
            p = subprocess.run([EVAL_EXE, inp], capture_output=True, text=True, timeout=60)
            self.assertNotEqual(p.returncode, 0)

    # ------------------------------------------------------------ 任务 E2：对手混合与接近塑形
    def test_export_relative_tolerance(self):
        """ppo.py 的导出一致性按“同一头同一行 logits 量级”归一的相对误差判断：正确导出远低于 1e-5，
        即使 logits 量级很大；布局错误（交换两个输出单元的偏置）远高于阈值。"""
        import torch
        from tools.train.policy import ActorCritic
        from tools.train.ppo import EXPORT_REL_TOL, export_relative_error
        torch.manual_seed(0)
        pol = ActorCritic(STUDENT_DIM, (9,), (64, 64))
        with torch.no_grad():
            pol.heads[0].weight.mul_(500.0)  # logits 放大到上百量级
            pol.heads[0].bias.copy_(torch.linspace(-50, 50, 9))
        data = pol.to_udnn(0, 1)
        self.assertLess(export_relative_error(pol, data), EXPORT_REL_TOL)
        m = udnn.read_udnn(data)
        W, b = m.layers[-1]
        b2 = b.copy()
        b2[[0, 8]] = b2[[8, 0]]
        m.layers[-1] = (W, b2)
        bad = udnn.pack_udnn(m)
        self.assertGreater(export_relative_error(pol, bad), 1e-2)

    def test_boss_mix_presets(self):
        self.assertEqual(BOSS_PRESETS, ("script", "skilled", "casual", "novice"))
        lib = load_lib()
        self.assertTrue(lib.has_e2)
        self.assertEqual(lib.dmk_boss_preset_count(), 4)
        self.assertEqual([lib.dmk_boss_preset_name(i).decode() for i in range(4)], list(BOSS_PRESETS))
        t5 = (ctypes.c_float * 5)()
        self.assertEqual(lib.dmk_boss_preset_tuning(0, t5), 1)
        self.assertEqual(list(t5), [1.0, 0.0, 0.0, 0.0, 1.0])  # script = 默认 tuning
        self.assertEqual(lib.dmk_boss_preset_tuning(9, t5), 0)
        # 默认：混合关闭，每局都是原脚本（指标 boss_preset = 0）
        env = make_env("student", 8, 0, max_ticks=300)
        np.testing.assert_array_equal(env.boss_mix(), np.zeros(4, np.float32))
        self.assertEqual({env.env_boss_preset(i) for i in range(8)}, {0})
        env.close()
        # 固定预设
        env = make_env("student", 8, 0, boss_preset="novice", max_ticks=300)
        self.assertEqual({env.env_boss_preset(i) for i in range(8)}, {3})
        rng = np.random.RandomState(0)
        got = []
        for _ in range(60):
            _, _, d, inf = env.step(random_actions(env, rng))
            if d.any():
                got += inf["metrics"]["boss_preset"][d].astype(int).tolist()
        self.assertTrue(got and set(got) == {3})
        env.close()
        # 混合：抽签确定（同 reset 种子相同）、分布大致符合权重、装了 NN 对手的环境记 -1
        env = make_env("student", 400, 0, boss_mix="default", max_ticks=60)
        a = [env.env_boss_preset(i) for i in range(400)]
        env.reset(0)
        self.assertEqual(a, [env.env_boss_preset(i) for i in range(400)])
        env.reset(1)
        self.assertNotEqual(a, [env.env_boss_preset(i) for i in range(400)])
        frac = np.bincount(a, minlength=4) / 400.0
        want = np.array([DEFAULT_BOSS_MIX[p] for p in BOSS_PRESETS])
        self.assertTrue((np.abs(frac - want) < 0.08).all(), frac)
        env.set_opponent(model_bytes(1, 5), env_mask=np.arange(400) == 0)
        self.assertEqual(env.env_boss_preset(0), -1)
        env.close()
        # 只给 script 权重 = 关闭：轨迹逐位相同（抽签不动参数随机化/学生混合的随机流）
        e1 = make_env("student", 4, 0, randomize=1.0, perks=True, max_ticks=900)
        e2 = make_env("student", 4, 0, randomize=1.0, perks=True, max_ticks=900, boss_mix={"script": 1.0})
        r1, r2 = rollout(e1, 3, 200, 1), rollout(e2, 3, 200, 1)
        for x, y in zip(r1, r2):
            self.assertEqual(x.tobytes(), y.tobytes())
        # 新手预设 + 同一动作序列：与原脚本轨迹不同（Boss 行为确实变了），且自身确定
        e3 = make_env("student", 4, 0, randomize=1.0, perks=True, max_ticks=900, boss_preset="novice")
        r3, r3b = rollout(e3, 3, 200, 1), rollout(e3, 3, 200, 1)
        self.assertNotEqual(r1[0].tobytes(), r3[0].tobytes())
        self.assertEqual(r3[0].tobytes(), r3b[0].tobytes())
        check_vecenv(e3, seed=2, steps=60)
        for e in (e1, e2, e3):
            e.close()
        # 非法参数
        with self.assertRaises(ValueError):
            make_env("boss", 2, 0, boss_mix="default")
        with self.assertRaises(ValueError):
            make_env("student", 2, 0, boss_mix=[1, -1, 0, 0])
        with self.assertRaises(KeyError):
            make_env("student", 2, 0, boss_preset="expert")
        with self.assertRaises(ValueError):
            make_env("student", 2, 0, boss_mix="default", boss_preset="novice")

    def test_approach_shaping(self):
        """接近塑形：每个步前存活的槽得 γΦ(s') − Φ(s)，Φ = −w·d/对角线；学生倒下或 Boss 死亡时 Φ(s') = 0。
        其余奖励全 0 时与按位置独立重算的值一致；默认 w 0.25、γ 0.99；Boss 角色默认 0 且不能设非 0。"""
        env = make_env("student", 2, 0)
        w0, g0 = env.shaping()
        self.assertAlmostEqual(w0, 0.25, places=6)
        self.assertAlmostEqual(g0, 0.99, places=6)
        env.close()
        env = make_env("boss", 2, 0)
        self.assertEqual(env.shaping()[0], 0.0)
        env.close()
        with self.assertRaises(ValueError):
            make_env("boss", 2, 0, reward={"s_approach": 0.1})
        with self.assertRaises(ValueError):
            make_env("student", 2, 0, shaping_gamma=1.5)

        W, G, N = 0.4, 0.97, 6
        z = dict(s_alive_tick=0, s_hit_boss=0, s_hit_taken=0, s_knockdown=0, s_boss_death=0, s_approach=W)
        env = make_env("student", N, 0, reward=z, shaping_gamma=G, perks=True, max_ticks=3000,
                       boss_preset="novice")
        self.assertAlmostEqual(env.shaping()[0], W, places=6)
        lib = env._lib
        widx, sid = ctypes.c_int32(), ctypes.c_uint32()
        xy, bxy = (ctypes.c_float * 4)(), (ctypes.c_float * 2)()
        diag = float(np.hypot(960.0, 720.0))

        def phis():
            out = {}
            for e in range(N):
                running = lib.dmk_boss_debug(env._h, e, bxy)
                for a in range(8):
                    if lib.dmk_agent_student(env._h, e, a, ctypes.byref(widx), ctypes.byref(sid)):
                        lib.dmk_student_debug(env._h, e, widx.value, xy, ctypes.byref(sid))
                        d = float(np.hypot(xy[0] - bxy[0], xy[1] - bxy[1]))
                        out[(e, a)] = (sid.value, -W * d / diag if running == 1 else 0.0)
            return out

        env.reset(11)
        rng = np.random.RandomState(5)
        checked = deaths = reused = 0
        for _ in range(700):
            before = phis()
            _, r, d, inf = env.step(random_actions(env, rng))
            after = phis()
            for e in range(N):
                for a in range(8):
                    if (e, a) not in before:
                        self.assertEqual(r[e, a], 0.0)
                        continue
                    s_id, p0 = before[(e, a)]
                    if d[e]:
                        # 局终：终止（Boss 死亡）Φ' = 0；截断时用局终观测时刻的位置，这里只核对终止
                        if inf["truncated"][e]:
                            continue
                        p1 = 0.0
                    elif (e, a) in after:
                        # 槽在 s' 仍报告存活（训练器延续自举）：Φ' 取该槽在 s' 的占用者。通常是同一名学生；
                        # 槽复用回退（极少见）时是新学生，此时仍按训练器视角的轨迹伸缩
                        p1 = after[(e, a)][1]
                        if after[(e, a)][0] != s_id:
                            reused += 1
                    else:
                        p1 = 0.0  # 本步内倒下（训练器不自举）
                        deaths += 1
                    self.assertAlmostEqual(float(r[e, a]), G * p1 - p0, places=5)
                    checked += 1
        env.close()
        self.assertGreater(checked, 5000)
        self.assertGreater(deaths, 5)

    @unittest.skipUnless(os.path.exists(EVAL_EXE), "需要 danmaku_eval")
    def test_evaluator_boss_preset(self):
        with tempfile.TemporaryDirectory() as td:
            inp, out = os.path.join(td, "in.json"), os.path.join(td, "out.json")

            def run(boss):
                with open(inp, "w", encoding="utf-8") as f:
                    json.dump({"boss": boss, "seeds": [1, 2, 3], "max_ticks": 3600, "perks": True}, f)
                p = subprocess.run([EVAL_EXE, inp, "-o", out], capture_output=True, text=True, timeout=300)
                if p.returncode != 0:
                    return p.returncode, None
                with open(out, encoding="utf-8") as f:
                    return 0, json.load(f)

            _, base = run({"kind": "script"})
            _, scr = run({"kind": "script", "preset": "script"})
            _, nov = run({"kind": "script", "preset": "novice"})
            _, cus = run({"kind": "script", "tuning": {"dodge_prob": 0.85, "aim_noise_deg": 20, "move_noise": 0.15,
                                                       "attack_rate": 0.12}})
            self.assertEqual(base["setup"]["boss_preset"], "script")
            self.assertEqual(nov["setup"]["boss_preset"], "novice")
            self.assertEqual(cus["setup"]["boss_preset"], "custom")
            self.assertAlmostEqual(nov["setup"]["boss_tuning"]["dodge_prob"], 0.85, places=5)
            self.assertEqual(base["tiers"][0]["games"], scr["tiers"][0]["games"])
            self.assertEqual(nov["tiers"][0]["games"], cus["tiers"][0]["games"])  # 预设 = 同值的逐项写法
            self.assertNotEqual(base["tiers"][0]["games"], nov["tiers"][0]["games"])
            self.assertEqual(run({"kind": "script", "preset": "expert"})[0], 2)
            self.assertEqual(run({"kind": "script", "tuning": {"speed": 1}})[0], 2)

    @unittest.skipUnless(os.path.exists(EVAL_EXE), "需要 danmaku_eval")
    def test_nn_boss_matches_deploy_path(self):
        """训练环境里由外部（numpy 参考前向 + 掩码 argmax）驱动的 Boss，与评估器的部署路径
        （全局 Boss 槽 + boss_ai_choose kind 1 + 桥接同款规范化）逐局结果一致。"""
        seeds = [3, 8]
        model = udnn.random_model(1, BOSS_DIM, [24], [9, 5, 16], 31)
        with tempfile.TemporaryDirectory() as td:
            bm = os.path.join(td, "b.udnn")
            with open(bm, "wb") as f:
                f.write(udnn.pack_udnn(model))
            inp, out = os.path.join(td, "in.json"), os.path.join(td, "out.json")
            with open(inp, "w", encoding="utf-8") as f:
                json.dump({"boss": {"kind": "model", "model": bm}, "seeds": seeds, "max_ticks": 2400,
                           "perks": True}, f)
            p = subprocess.run([EVAL_EXE, inp, "-o", out], capture_output=True, text=True, timeout=300)
            self.assertEqual(p.returncode, 0, p.stderr)
            with open(out, encoding="utf-8") as f:
                games = json.load(f)["tiers"][0]["games"]
        env = DanmakuVecEnv("boss", len(seeds), seed=0, max_ticks=2400, perks=True, auto_reset=False)
        for i, s in enumerate(seeds):
            self.assertEqual(env._lib.dmk_reset_one(env._h, i, s), 1)
        obs = env._snapshot()
        finished = {}
        for _ in range(2400 // 6 + 2):
            mask = env.action_mask()
            a = np.zeros((len(seeds), 1, 3), np.int32)
            for i in range(len(seeds)):
                mv, sk, am = udnn.forward(model, obs[i, 0], order="seq")
                sk = np.where(mask[i, 0, 9:14], sk, -np.inf)
                a[i, 0] = [int(np.argmax(mv)), int(np.argmax(sk)), int(np.argmax(am))]
            obs, r, d, inf = env.step(a)
            for i in np.nonzero(d)[0]:
                finished[i] = {k: float(inf["metrics"][k][i]) for k in env.metric_names}
            if len(finished) == len(seeds):
                break
        env.close()
        self.assertEqual(len(finished), len(seeds))
        for i, g in enumerate(games):
            m = finished[i]
            self.assertEqual(int(m["ticks"]), g["ticks"], "seed %d" % seeds[i])
            self.assertEqual(int(m["kills"]), g["kills"])
            self.assertEqual(int(m["boss_hits"]), g["boss_hits_taken"])
            self.assertEqual([int(m["use_" + p]) for p in ("ring", "course", "mine", "shower")], g["accepted"])


if __name__ == "__main__":
    unittest.main()
