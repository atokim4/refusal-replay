#!/usr/bin/env python3
"""Freeze the census frame: one file per repo (seeded), then a seeded split into held-out / dev / census.

Held-out is labelled blind by a separate reviewer BEFORE the detector exists; dev is for building the detector.
usage: sample.py DISCOVER.json OUT_DIR
"""
import hashlib, json, random, sys
from pathlib import Path

SEED = "claude-refusal-census-2026-12-22"
EXCLUDE_OWNERS = {"github.com/anthropics"}  # the SDKs' own repos: examples and tests of the API itself


def h(s):
    return hashlib.sha256((SEED + s).encode()).hexdigest()


def main():
    data = json.load(open(sys.argv[1]))
    out = Path(sys.argv[2])
    by_repo = {}
    excluded = set()
    for hit in data["hits"]:
        owner = "/".join(hit["repo"].split("/")[:2])
        if owner in EXCLUDE_OWNERS:
            excluded.add(hit["repo"])
            continue
        by_repo.setdefault(hit["repo"], []).append(hit)
    units = []
    for repo, hits in by_repo.items():
        pick = min(hits, key=lambda x: h(x["path"]))  # deterministic, content-blind choice
        units.append({**pick, "files_in_repo": len(hits)})
    units.sort(key=lambda u: u["repo"])
    random.Random(SEED).shuffle(units)
    for i, u in enumerate(units):
        u["id"] = f"u{i:04d}"
        u["split"] = "heldout" if i < 40 else "dev" if i < 80 else "census"
    json.dump({"seed": SEED, "source": sys.argv[1], "excluded_repos": sorted(excluded), "units": units},
              open(out / "frame.json", "w"), indent=1)
    counts = {s: sum(u["split"] == s for u in units) for s in ("heldout", "dev", "census")}
    print(f"{len(units)} repos ({len(excluded)} excluded) -> {counts}", file=sys.stderr)


if __name__ == "__main__":
    main()
