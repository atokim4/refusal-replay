#!/usr/bin/env python3
"""Counts for the schema-failure census. usage: report.py  (reads the JSON files next to it)"""
import json
import math
from collections import Counter
from pathlib import Path

HERE = Path(__file__).parent
labels = {x["id"]: x for x in json.loads((HERE / "labels.json").read_text())}
blind = json.loads((HERE / "labels-blind-third.json").read_text())


def wilson(k, n, z=1.96):
    p, d = k / n, 1 + z * z / n
    mid, half = (p + z * z / (2 * n)) / d, z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return f"{k}/{n} = {100 * p:.1f}% (95% CI {100 * (mid - half):.0f}-{100 * (mid + half):.0f}%)"


pop = [x for x in labels.values() if x["in_population"]]
dec = [x for x in pop if x["label"] != "unknown"]
print(f"candidates read {len(labels)}, in population {len(pop)}, decidable {len(dec)}")
print("mechanism", dict(Counter(x["mechanism"] for x in pop)))
for name, n in Counter(x["label"] for x in dec).most_common():
    print(f"  {name:14}", wilson(n, len(dec)))
print("stop check:")
for name, n in Counter(x["stop_check"] for x in dec).most_common():
    print(f"  {name:24}", wilson(n, len(dec)), dict(Counter(x["label"] for x in dec if x["stop_check"] == name)))
bad = [x for x in dec if x["label"] in ("bad_data_on", "runs_tool")]
print("bad_data_on + runs_tool", wilson(len(bad), len(dec)), dict(Counter(x["where"] for x in bad)))
print("rejected by 5.6 as built", dict(Counter(x["rejected_by_56"] for x in pop)),
      dict(Counter(p for x in pop if x["rejected_by_56"] == "yes" for p in x["rejected_params"])),
      "yes, by gate", dict(Counter(x.get("rejected_gate", "none") for x in pop if x["rejected_by_56"] == "yes")))
both = [b for b in blind if b["in_population"] and labels[b["id"]]["in_population"]]
same = sum(b["label"] == labels[b["id"]]["label"] for b in both)
pop_same = sum(b["in_population"] == labels[b["id"]]["in_population"] for b in blind)
print(f"blind third: population {pop_same}/{len(blind)}, class {same}/{len(both)}")
