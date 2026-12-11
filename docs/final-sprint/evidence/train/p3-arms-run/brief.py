import json, sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from watch import status, ARMS
for a in ARMS:
    s = status(a)
    if not s.get("update"): print(a, "no data"); continue
    e = s["last_eval"] or {}
    print("%-6s u=%d steps=%.3g t=%.2fh sps=%d ret=%.2f ent=%.3f share=%s lock=%s run=%d/%d nan=%d | ev@%s ret=%s kills=%s ticks=%s dead=%s use=%s/%s/%s/%s" % (
        a, s["update"], s["env_steps"], s["time_h"], s["sps"], s["ret_ma20"], s["ent_ma20"],
        "/".join("%.3f" % v for v in s["share_ma20"]), s["lock_triggered_at_update"], s["current_run"], s["max_run"], s["nan_rows"],
        e.get("update"), e.get("eval_return"), e.get("eval_kills"), e.get("eval_ticks"), e.get("eval_boss_dead"),
        e.get("eval_use_ring"), e.get("eval_use_course"), e.get("eval_use_mine"), e.get("eval_use_shower")))
