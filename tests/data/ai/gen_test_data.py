"""生成 tests/data/ai/ 下的 UDNN1 测试模型与 numpy 前向测试向量（任务 A2）。

用法（在仓库根目录）：
    .venv/Scripts/python.exe tests/data/ai/gen_test_data.py

输出（体积都很小，已入库；C 侧测试 tests/test_ai_nn.c 读取）：
    student_a.udnn / student_b.udnn   角色 0，obs_dim=140（AI_STUDENT_OBS_DIM），头 [9]
    boss_a.udnn / boss_b.udnn         角色 1，obs_dim=232（AI_BOSS_OBS_DIM），头 [9,5,16]
    *.vec                             每个模型 24 行测试向量（obs + numpy 前向 logits，order="seq"）
特征维度变化时需要同步修改下面的 AI_STUDENT_OBS_DIM / AI_BOSS_OBS_DIM 并重新生成；
C 测试会比对维度，不一致时给出明确失败信息。
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, ROOT)

from tools.train import udnn  # noqa: E402

AI_FEATURE_VERSION = 1
AI_STUDENT_OBS_DIM = 140
AI_BOSS_OBS_DIM = 232

SPECS = [
    ("student_a", udnn.ROLE_STUDENT, AI_STUDENT_OBS_DIM, [24], [9], 11),
    ("student_b", udnn.ROLE_STUDENT, AI_STUDENT_OBS_DIM, [32, 16, 8], [9], 12),
    ("boss_a", udnn.ROLE_BOSS, AI_BOSS_OBS_DIM, [32], [9, 5, 16], 21),
    ("boss_b", udnn.ROLE_BOSS, AI_BOSS_OBS_DIM, [24, 16, 12], [9, 5, 16], 22),
]

for name, role, obs_dim, hidden, heads, seed in SPECS:
    model = udnn.random_model(role, obs_dim, hidden, heads, seed, AI_FEATURE_VERSION)
    data = udnn.pack_udnn(model)
    with open(os.path.join(HERE, name + ".udnn"), "wb") as f:
        f.write(data)
    obs, logits = udnn.make_test_vectors(model, 24, seed + 100, order="seq")
    with open(os.path.join(HERE, name + ".vec"), "wb") as f:
        f.write(udnn.pack_vectors(obs, logits))
    print("%s: model %d bytes, 24 vectors" % (name, len(data)))
