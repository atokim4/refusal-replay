#!/usr/bin/env python3
"""Census numbers from the frozen detector output: headline share with a Wilson 95% CI, plus breakdowns.

usage: report.py FRAME.json SPLITS_V2.json DETECTOR_CENSUS.json FILES_DIR OUT.json
Every number in RESULTS.md comes from OUT.json; every unit id is listed per cell so it can be re-read.
"""
from __future__ import annotations

import json
import math
import re
import sys
from collections import defaultdict
from pathlib import Path

IGNORED = {"ignored_text_accepted", "ignored_but_error"}
LANG = {".py": "Python", ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".js": "JavaScript",
        ".mjs": "JavaScript", ".cjs": "JavaScript", ".jsx": "JavaScript", ".go": "Go", ".rs": "Rust",
        ".java": "Java", ".kt": "Kotlin", ".cs": "C#", ".rb": "Ruby", ".php": "PHP", ".swift": "Swift"}
FAMILY_RE = re.compile(r"claude-(?:opus|sonnet|fable|haiku|mythos)-5[-.](\d+)", re.I)


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return (0.0, 0.0)
    p = k / n
    den = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return (round(centre - half, 4), round(centre + half, 4))


def cell(ids_by_label: dict[str, list[str]]) -> dict:
    ign = sorted(ids_by_label.get("ignored_text_accepted", []) + ids_by_label.get("ignored_but_error", []))
    han = sorted(ids_by_label.get("handled", []))
    n = len(ign) + len(han)
    return {
        "decidable": n,
        "ignored": len(ign),
        "text_accepted": len(ids_by_label.get("ignored_text_accepted", [])),
        "handled": len(han),
        "unknown": len(ids_by_label.get("unknown", [])),
        "ignored_share": round(len(ign) / n, 4) if n else None,
        "ignored_ci95": wilson(len(ign), n),
        "ids": {k: sorted(v) for k, v in ids_by_label.items()},
    }


def family(text: str) -> str:
    minors = {int(m) for m in FAMILY_RE.findall(text)}
    if 6 in minors:
        return "names a 5.6 model"
    if minors and max(minors) == 5:
        return "5.5 newest named"
    return "older 5.x only"


def main(argv: list[str]) -> int:
    frame = json.load(open(argv[1]))
    census_ids = set(json.load(open(argv[2]))["census_remaining"])
    det = json.load(open(argv[3]))["labels"]
    files = Path(argv[4])
    units = {u["id"]: u for u in frame["units"] if u["id"] in census_ids}
    assert set(det) == census_ids, "detector output must cover exactly the census split"

    overall: dict[str, list[str]] = defaultdict(list)
    by: dict[str, dict[str, dict[str, list[str]]]] = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    for uid, u in units.items():
        lab = det[uid]["label"]
        overall[lab].append(uid)
        ext = Path(u["path"]).suffix.lower()
        by["language"][LANG.get(ext, "other")][lab].append(uid)
        text = (files / f"{uid}.txt").read_text(errors="replace")
        by["model_family"][family(text)][lab].append(uid)
        stars = u.get("stars") or 0
        by["stars"]["≥1000" if stars >= 1000 else "100–999" if stars >= 100 else "<100"][lab].append(uid)
        sdk = bool(re.search(r"messages\s*\.\s*(?:create|stream)\s*\(|Messages\s*\.\s*(?:New|Create)", text))
        by["call_style"]["SDK method" if sdk else "raw HTTP / other"][lab].append(uid)

    out = {
        "detector": "detect.py @ git tag detector-v2",
        "split": "census2 (census minus held-out-2)",
        "units": len(units),
        "overall": cell(overall),
        "by": {dim: {k: cell(v) for k, v in sorted(cells.items())} for dim, cells in by.items()},
    }
    Path(argv[5]).write_text(json.dumps(out, indent=1, ensure_ascii=False))
    o = out["overall"]
    print(f"units {out['units']} decidable {o['decidable']} ignored {o['ignored']} ({o['ignored_share']}) "
          f"CI {o['ignored_ci95']} text_accepted {o['text_accepted']} handled {o['handled']}")
    for dim, cells in out["by"].items():
        for k, c in cells.items():
            print(f"  {dim:12} {k:22} n={c['decidable']:3} ignored={c['ignored']:3} share={c['ignored_share']} CI={c['ignored_ci95']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
