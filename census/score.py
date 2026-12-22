#!/usr/bin/env python3
"""Agreement of detector labels with reference labels. usage: score.py REF.json DET.json [--show]"""
import json, sys
from collections import Counter
LABELS = ["handled", "ignored_text_accepted", "ignored_but_error", "unknown"]
ref = json.load(open(sys.argv[1]))["labels"]; det = json.load(open(sys.argv[2]))["labels"]
ids = sorted(ref)
agree = sum(ref[i]["label"] == det[i]["label"] for i in ids)
print(f"units {len(ids)}  exact agreement {agree}/{len(ids)}")
conf = Counter((ref[i]["label"], det[i]["label"]) for i in ids)
print("ref \\ det".ljust(24) + "".join(l[:10].rjust(12) for l in LABELS))
for r in LABELS:
    print(r.ljust(24) + "".join(str(conf[(r, d)]).rjust(12) for d in LABELS))
for l in LABELS:
    tp = conf[(l, l)]; p = sum(conf[(r, l)] for r in LABELS); g = sum(conf[(l, d)] for d in LABELS)
    print(f"{l:24} precision {tp}/{p}  recall {tp}/{g}")
# headline-relevant: among units both call decidable, ignored vs handled
ign = {"ignored_text_accepted", "ignored_but_error"}
both = [i for i in ids if ref[i]["label"] != "unknown" and det[i]["label"] != "unknown"]
same_side = sum((ref[i]["label"] in ign) == (det[i]["label"] in ign) for i in both)
print(f"decidable by both: {len(both)}; ignored-vs-handled agreement {same_side}/{len(both)}")
if "--show" in sys.argv:
    for i in ids:
        if ref[i]["label"] != det[i]["label"]:
            print(i, "ref", ref[i]["label"], "| det", det[i]["label"], det[i]["evidence"], det[i]["why"])
