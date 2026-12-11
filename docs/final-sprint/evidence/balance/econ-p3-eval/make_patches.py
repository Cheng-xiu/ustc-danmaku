"""生成 P3 复评用经济补丁：v7 补丁全部 30 键 + 递增费 5 键（四招同一 α，封顶余量 r）。
version 8 只进 config_hash（param_table.c），不影响对局；α=0 直接用 v7 原补丁，不生成文件。
用法（工作树根）：D:/ustc-danmaku/.venv/Scripts/python.exe -X utf8 tools/balance/runs/econ-p3-eval/make_patches.py
"""
import json, os
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
V7 = "docs/final-sprint/evidence/balance/v7/patch_v7.json"
v7 = json.load(open(os.path.join(ROOT, V7), encoding="utf-8"))
base = dict(v7["params"])
assert len(base) == 30 and not any(k.startswith("econ.") for k in base)
for alpha, r in ((40, 150), (80, 150)):
    p = dict(base)
    for pat in ("ring", "course", "mine", "shower"):
        p["econ.%s.escalation_permille" % pat] = alpha
    p["econ.cost_cap_margin_permille"] = r
    doc = {"version": 8,
           "name": "经济 v2 P3 复评补丁 α=%d‰ r=%d‰（评估用，未发布）" % (alpha, r),
           "notes": "v7 补丁 30 键原值 + 四招 escalation_permille=%d、cost_cap_margin_permille=%d；与 P3 臂 econ%d 训练基值相同"
                    "（训练时另有 0.5 强度局部随机化，复评不随机化）。AI 虚拟玩家对局评估用，不是真人数据。" % (alpha, r, alpha),
           "params": [[k, v] for k, v in sorted(p.items())],
           "source": "econ-p3-eval:make_patches.py"}
    fn = os.path.join(HERE, "patch_a%dr%d.json" % (alpha, r))
    json.dump(doc, open(fn, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(fn, len(p))
