#!/usr/bin/env python3
"""Snapshot unit files at their indexed commit from raw.githubusercontent.com.
usage: fetch.py FRAME.json SPLIT[,SPLIT] OUT_DIR"""
import json, sys, time, urllib.parse, urllib.request
from pathlib import Path

frame = json.load(open(sys.argv[1]))
splits = set(sys.argv[2].split(","))
out = Path(sys.argv[3]); out.mkdir(parents=True, exist_ok=True)
ok = miss = 0
for u in frame["units"]:
    if u["split"] not in splits:
        continue
    dest = out / f"{u['id']}.txt"
    if dest.exists():
        ok += 1; continue
    owner_repo = u["repo"].removeprefix("github.com/")
    ref = u.get("commit") or "HEAD"
    url = f"https://raw.githubusercontent.com/{owner_repo}/{ref}/{urllib.parse.quote(u['path'])}"
    try:
        body = urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "refusal-census/0.1"}), timeout=30).read()
        dest.write_bytes(body); ok += 1
    except Exception as e:
        print(f"{u['id']} {url} -> {e}", file=sys.stderr); miss += 1
    time.sleep(0.2)
print(f"fetched {ok}, missing {miss}", file=sys.stderr)
