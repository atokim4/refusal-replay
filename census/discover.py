#!/usr/bin/env python3
"""Find public files that name a Claude 5.x model ID and call the Messages API in the same file.

Source: Sourcegraph public code search (indexes a subset of public GitHub; GitHub code search needs a login).
usage: discover.py OUT.json
"""
import json, sys, time, urllib.parse, urllib.request

API = "https://sourcegraph.com/.api/search/stream"
MODEL = r"claude-(opus|sonnet|fable|haiku|mythos)-5(-[0-9])?\b"
CALL = r"messages\.(create|stream)|/v1/messages|Messages\.New|messages\(\)\.create"
LANGS = r"\.(py|ts|tsx|js|jsx|mjs|cjs|go|rb|php|java|kt|cs|rs)$"
BASE = f"fork:no archived:no count:all timeout:150s file:{LANGS} -file:(test|spec|mock|fixture|example|\\.d\\.ts) file:has.content({CALL})"


def search(q):
    url = API + "?" + urllib.parse.urlencode({"q": q, "v": "V3", "display": "5000"})
    req = urllib.request.Request(url, headers={"Accept": "text/event-stream", "User-Agent": "refusal-census/0.1"})
    hits, alerts, event = [], [], None
    with urllib.request.urlopen(req, timeout=200) as r:
        for raw in r:
            line = raw.decode("utf-8", "replace").rstrip("\n")
            if line.startswith("event: "):
                event = line[7:]
            elif line.startswith("data: ") and event in ("matches", "alert"):
                data = json.loads(line[6:])
                if event == "alert":
                    alerts.append(data.get("title"))
                    continue
                for m in data:
                    if m.get("type") == "content":
                        hits.append({"repo": m["repository"], "path": m["path"], "commit": m.get("commit"),
                                     "stars": m.get("repoStars"), "lastCommit": m.get("repoLastFetched")})
    return hits, alerts


def main():
    q = f"/{MODEL}/ {BASE}"
    hits, alerts = search(q)
    out = {"queried_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "query": q, "alerts": alerts, "hits": hits}
    json.dump(out, open(sys.argv[1], "w"), indent=1)
    print(f"{len(hits)} files in {len({h['repo'] for h in hits})} repos; alerts={alerts}", file=sys.stderr)


if __name__ == "__main__":
    main()
