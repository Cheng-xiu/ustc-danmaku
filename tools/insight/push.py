"""把画像包推到服务器：POST /api/admin/insight（apps/server/README.md 的“画像包格式”）。

用法：
    ADMIN_TOKEN=… .venv/Scripts/python.exe -m tools.insight.push --server http://127.0.0.1:8080
        --cluster runs/x/cluster.json --als runs/x/als.json [--save runs/x/insight.json] [--dry-run]

请求体 = {centroids, personaNames, banditPriors, patternWeights}：
- centroids / personaNames 取 cluster.json 的 insight（真人数据不足时为机器人质心；来源写在 insight.json 的 _meta，
  服务器不保存这个字段）；
- banditPriors 取 als.json，只保留画像名在 personaNames 里的项和 "new"；
- patternWeights 留空（第二环的人类项另行提供）。
ADMIN_TOKEN 只从环境变量读。--dry-run 只打印摘要不联网。
"""
from __future__ import annotations

import argparse
import json
import os
import sys

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from tools.insight.common import http_request, read_json, utf8_stdout, write_json  # noqa: E402


def build_body(cluster_doc: dict, als_doc: dict | None) -> tuple[dict, dict]:
    ins = cluster_doc["insight"]
    names = ins["personaNames"]
    priors = {}
    if als_doc:
        priors = {k: v for k, v in als_doc["banditPriors"].items() if k in names or k == "new"}
    body = {"centroids": ins["centroids"], "personaNames": names, "banditPriors": priors, "patternWeights": {}}
    meta = dict(ins.get("_meta", {}))
    if als_doc:
        meta["priorsSource"] = als_doc.get("side")
    return body, meta


def main(argv=None) -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(description="POST /api/admin/insight")
    ap.add_argument("--server", required=True)
    ap.add_argument("--cluster", required=True)
    ap.add_argument("--als", default=None)
    ap.add_argument("--save", default=None, help="把请求体（附 _meta 来源说明）另存为 JSON")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    body, meta = build_body(read_json(a.cluster), read_json(a.als) if a.als else None)
    if a.save:
        write_json(a.save, {**body, "_meta": meta})
    print(f"画像 {body['personaNames']}，特征 {len(body['centroids']['featureNames'])} 维，"
          f"先验画像 {sorted(body['banditPriors'])}；质心来源 {meta.get('centroidSource')}")
    if a.dry_run:
        return 0
    token = os.environ.get("ADMIN_TOKEN", "")
    if not token:
        raise SystemExit("需要 ADMIN_TOKEN 环境变量")
    code, text = http_request(a.server.rstrip("/") + "/api/admin/insight", method="POST", token=token, body=body)
    print(f"HTTP {code} {text[:300]}")
    if code != 200:
        return 1
    code2, text2 = http_request(a.server.rstrip("/") + "/api/insight")
    if code2 == 200:
        print("GET /api/insight → " + json.dumps(json.loads(text2), ensure_ascii=False)[:400])
    return 0


if __name__ == "__main__":
    sys.exit(main())
