"""P3 三臂看护：读 tools/train/runs/boss-p3-<arm>/log.csv，打印进度、移动平均与锁死判据。
锁死判据（economy-v2-p3-train.md 任务约定）：第 100 次更新之后，train_use_ring+train_use_mine 占四招
train_use_* 合计 <1%，且连续 100 次更新。某次更新没有结束局（train_use_* 为空）时不计入也不打断连续计数。
只读日志，不改训练。全部为 AI 虚拟玩家对局。"""
import csv, json, math, os, sys
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), *[".."] * 5))
ARMS = ["econ40", "econ80", "ctrl"]
USE = ["train_use_ring", "train_use_course", "train_use_mine", "train_use_shower"]

def f(x):
    try:
        v = float(x); return v
    except (TypeError, ValueError):
        return None

def load(arm):
    p = os.path.join(ROOT, "tools/train/runs/boss-p3-%s/log.csv" % arm)
    if not os.path.exists(p):
        return []
    with open(p, newline="", encoding="utf-8") as fh:
        return list(csv.DictReader(fh))

def ma(rows, key, n=20):
    vals = [f(r.get(key)) for r in rows[-n:]]
    vals = [v for v in vals if v is not None]
    return sum(vals) / len(vals) if vals else None

def lock_scan(rows):
    run = 0; first = None; maxrun = 0; nan = 0
    for r in rows:
        u = int(r["update"])
        for k in ("entropy", "mean_return", "value_loss"):
            v = f(r.get(k))
            if v is not None and (math.isnan(v) or math.isinf(v)):
                nan += 1
        if u <= 100:
            continue
        us = [f(r.get(k)) for k in USE]
        if any(v is None for v in us):
            continue
        tot = sum(us)
        share = (us[0] + us[2]) / tot if tot > 0 else 0.0
        if share < 0.01:
            run += 1
            maxrun = max(maxrun, run)
            if run >= 100 and first is None:
                first = u
        else:
            run = 0
    return {"lock_triggered_at_update": first, "current_run": run, "max_run": maxrun, "nan_rows": nan}

def status(arm):
    rows = load(arm)
    tr = [r for r in rows if r.get("env_steps") and int(r["update"]) > 0]
    if not tr:
        return {"arm": arm, "updates": 0}
    last = tr[-1]
    us = [ma(tr, k) for k in USE]
    tot = sum(v for v in us if v is not None) or 0
    ev = [r for r in rows if f(r.get("eval_return")) is not None]
    out = {"arm": arm, "update": int(last["update"]), "env_steps": int(last["env_steps"]),
           "time_h": round(float(last["time_s"]) / 3600, 3), "sps": round(float(last["sps"])),
           "ret_ma20": ma(tr, "mean_return"), "ent_ma20": ma(tr, "entropy"),
           "use_ma20": [round(v, 3) if v is not None else None for v in us],
           "share_ma20": [round(v / tot, 4) if (v is not None and tot) else None for v in us],
           "kl_last": f(last["approx_kl"]),
           "last_eval": None if not ev else {k: ev[-1].get(k) for k in (
               "update", "eval_return", "eval_kills", "eval_ticks", "eval_boss_dead", "eval_truncated",
               "eval_use_ring", "eval_use_course", "eval_use_mine", "eval_use_shower")}}
    out.update(lock_scan(tr))
    return out

if __name__ == "__main__":
    for a in (sys.argv[1:] or ARMS):
        print(json.dumps(status(a), ensure_ascii=False))
