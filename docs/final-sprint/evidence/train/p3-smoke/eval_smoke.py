"""P3 冒烟：用 danmaku_eval（kind=model）装载冒烟导出的 .udnn，v7 补丁 + econ 示意值，跑几局 10 分钟。AI 虚拟玩家数据。"""
import json, subprocess, sys, os, hashlib
ROOT = os.getcwd()
exe = os.path.abspath("build/train-env-p3/danmaku_eval.exe")
patch = json.load(open("docs/final-sprint/evidence/balance/v7/patch_v7.json", encoding="utf-8"))
econ = [["econ.ring.escalation_permille", 40], ["econ.course.escalation_permille", 40],
        ["econ.mine.escalation_permille", 40], ["econ.shower.escalation_permille", 40],
        ["econ.cost_cap_margin_permille", 150]]
models = {"b1_07630": "apps/web/src/content/models/boss-b1_07630.udnn",
          "smoke_warm": "tools/train/runs/boss-p3-smoke/models/boss_last.udnn",
          "smoke_cold": "tools/train/runs/boss-p3-smoke-cold/models/boss_last.udnn"}
tiers = [{"name": "t0", "model": None}, {"name": "t2", "model": "apps/web/src/content/models/t2-s1_00960.udnn", "mix": 1000}]
out = {}
for econ_on in (False, True):
    for tag, m in models.items():
        inp = {"params": patch["params"] + (econ if econ_on else []), "patch_version": 7,
               "boss": {"kind": "model", "model": m}, "student_tiers": tiers,
               "seeds": list(range(1, 17)), "max_ticks": 36000, "perks": True, "students": 3,
               "field": [960, 720], "threads": 6}
        ip = "build/p3-scratch/in_%s_%d.json" % (tag, econ_on); op = ip.replace("in_", "out_")
        json.dump(inp, open(ip, "w", encoding="utf-8"))
        r = subprocess.run([exe, ip, "-o", op], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        res = json.load(open(op, encoding="utf-8"))
        out[(tag, econ_on)] = res
        tops = {k: v for k, v in res.items() if k not in ("tiers",)}
        S = res["setup"]
        print("== %s econ=%s boss_kind=%s boss_model_hash=%s model=%s seeds=%s max_ticks=%s feature_version=%s" % (
            tag, econ_on, S["boss_kind"], S["boss_model_hash"], S["boss_model"], S["seeds"], S["max_ticks"], S["feature_version"]))
        for t in res["tiers"]:
            M = t["metrics"]; P = M["patterns"]; g = t["games"]
            kills = [x["kills"] for x in g]
            ge124 = sum(1 for k in kills if k >= 124)
            print("  %s hash=%s games=%d dead=%d med_kills=%s P(>=124)=%d/%d use%%=%s energy%%=%s paid/use=%s idle_full=%.3f" % (
                t["name"], t["config_hash"], M["games"], M["boss_dead"], M["kills"]["median"], ge124, len(kills),
                "/".join("%.1f" % (100*P[p]["use_share"]) for p in ("ring","course","mine","shower")),
                "/".join("%.1f" % (100*P[p]["energy_share"]) for p in ("ring","course","mine","shower")),
                "/".join(("%.1f" % (P[p]["energy_spent"]/P[p]["accepted"])) if P[p]["accepted"] else "-" for p in ("ring","course","mine","shower")),
                M["energy_full_idle_ratio"]))
json.dump({"%s|econ=%s" % k: v for k, v in out.items()}, open("build/p3-scratch/eval_smoke_all.json","w",encoding="utf-8"))
