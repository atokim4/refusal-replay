#!/usr/bin/env python3
"""Static detector for PROTOCOL.md labels: does a file check stop_reason == "refusal" before using Claude text?

Heuristic and line-based on purpose: it has to run on Python, TS/JS, Go, Rust, Java/Kotlin and others
without a parser per language, and every label must point at the lines that decided it.

usage: detect.py FRAME.json SPLIT[,SPLIT] FILES_DIR OUT.json
"""
from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

HANDLED = "handled"
ACCEPTED = "ignored_text_accepted"
ERRORED = "ignored_but_error"
UNKNOWN = "unknown"
SEVERITY = {ACCEPTED: 3, ERRORED: 2, HANDLED: 1}

WINDOW = 200  # lines after a call site that belong to it (cut at the next call site)

# A Messages API call: SDK method, Go/Java SDK, or the endpoint URL as a string literal (raw HTTP).
CALL_RES = [
    re.compile(r"\bmessages\s*\.\s*(?:with_raw_response\s*\.\s*)?(?:create|stream)\s*\("),
    re.compile(r"\bMessages\s*\.\s*(?:New|Create)(?:Streaming|Async)?\s*\("),
    re.compile(r"\bmessages\(\)\s*\.\s*create(?:Streaming)?\s*\("),
    re.compile(r"""["'`][^"'`\n]*/v1/messages(?![/\w-])[^"'`\n]*["'`]"""),
]
# The endpoint declared as a route of our own server = proxy / gateway.
ROUTE_RE = re.compile(
    r"""(?:\.(?:post|all|route|handle|HandleFunc|Handle)\s*\(|@\w+\.(?:post|route)\s*\(|"""
    r"""\b(?:url|pathname|path|URL\.Path)\??\.?\s*(?:===?|startsWith\(|startswith\(|HasPrefix\())\s*["'`][^"'`\n]*/v1/messages"""
)
# A name bound to the endpoint URL, then used in an HTTP call.
URL_CONST_RE = re.compile(r"""\b([A-Za-z_]\w*)\s*(?::=|=|:)\s*(?:f|r)?["'`][^"'`\n]*/v1/messages(?![/\w-])""")
HTTP_CALL_RE = re.compile(r"\b(?:SendAsync|PostAsync\w*|fetch|post\w*|urlopen|Request|NewRequest\w*|request|axios\.\w+|requests\.\w+|httpx\.\w+|client\.\w+|_post\w*)\s*\(")
# The file emits Messages API wire events itself, or runs an HTTP server: a mock, gateway or translator.
EMIT_RE = re.compile(r"""["']?type["']?\s*:\s*["'](?:message_start|content_block_delta|message_delta)["']""")
SERVER_RE = re.compile(r"\bcreateServer\s*\(|\bHTTPServer\s*\(|httptest\.NewServer|\bBaseHTTPRequestHandler\b|\bnew\s+Hono\s*\(|\bexpress\s*\(\s*\)")
# Paths where the file-level fallback should not guess (relays, test doubles, generators).
NO_GUESS_PATH_RE = re.compile(r"(?:^|/)(?:gateway|proxy|relay|router|mock\w*|fake\w*|fixtures?|e2e|scripts?/generate\w*)(?:/|[-_.]|$)", re.I)
RETURN_RAW_RE = re.compile(r"\breturn\s+(?:await\s+)?[\w.]*messages\s*\.\s*(?:create|stream)\s*\(")

# Text taken out of a response.
TEXT_RES = [
    re.compile(r"(?<![\w.])(?:block|b|c|part|item|blk|chunk|content|piece|seg|x|cb)\s*\??\.\s*text\b(?!\s*\()"),
    re.compile(r"\bdelta\s*\??\.\s*text\b(?!\s*\()|\bdelta\[\s*['\"]text['\"]\s*\]"),
    re.compile(r"\bcontent\s*\[\s*(?:0|-1|i|idx)\s*\]\s*(?:\.\s*text\b|\[\s*['\"]text['\"]\s*\])"),
    re.compile(r"""(?<=[\w\)\]])\[\s*["']text["']\s*\](?!\s*=)"""),
    re.compile(r"""\.get\(\s*["']text["']"""),
    re.compile(r"\b\w*[Bb]lock\.Text\b|\bdelta\.Text\b|\bevent\.Delta\.Text\b|\btextBlock\b"),
    re.compile(r"\bText\s*\{\s*text\b|\bTextDelta\b|\bContentBlock::Text\b|\bContent::Text\b"),
    re.compile(r"\bget_final_text\s*\(|\bfinalText\s*\(|\btext_stream\b|\btextStream\b|\.on\(\s*['\"]text['\"]"),
    re.compile(r"""["']text_delta["']"""),
    re.compile(r"OfType<\w*TextBlock>|\bas\s+\w*TextBlock\b|instanceof\s+\w*TextBlock\b|isinstance\([^)]*TextBlock"),
    re.compile(r"(?<![\w.])(?:c|b|block|blk|part)\s*\.\s*type\s*===?\s*['\"]text['\"]"),
]
STREAMING_CALL_RE = re.compile(r"NewStreaming|createStreaming|messages\s*\.\s*stream\s*\(|stream\s*[:=]\s*(?:True|true)")
STREAM_RE = re.compile(r"""text_delta|content_block_delta|text_stream|textStream|\.on\(\s*['"]text['"]|TextDelta|delta\.Text""")

# Branches on stop_reason that can keep a refusal from being used as an answer.
_SR = r"(?:stop_reason|stopReason|StopReason|stop-reason|finish_reason)"
REFUSAL_CHECK_RES = [
    re.compile(r"""(?:==|===|!=|!==|\bis\b|\bequals\b|\bmatches\b)\s*\(?\s*["']refusal["']"""),
    re.compile(r"""["']refusal["']\s*(?:==|===|!=|!==|\.equals)"""),
    re.compile(r"""["']refusal["']\)?\s*(?:=>|->|:)\s*[\w:.]*(?:Refus|Block|Filter|Error|Declin|Incomplete)"""),
    re.compile(r"""\bcase\s+["']refusal["']|\bStopReasonRefusal\b|\bStopReason::Refusal\b|\bREFUSAL\b"""),
    re.compile(r"""\bin\s*[\(\[\{][^)\]\}\n]*["']refusal["']"""),
    re.compile(r"""["']refusal["']\s*[:=]>?\s*\w"""),  # dispatch table keyed by "refusal" (checked below)
]
ALLOWLIST_RES = [
    re.compile(_SR + r"""[^=\n]{0,40}(?:!=|!==)\s*["'](?:end_turn|stop_sequence)["']"""),
    re.compile(_SR + r"""[^\n]{0,40}\bnot\s+in\s*[\(\[\{][^)\]\}\n]*["'](?:end_turn|tool_use|stop_sequence)["']"""),
    re.compile(r"""!\s*\[[^\]\n]*["']end_turn["'][^\]\n]*\]\s*\.includes\(\s*[\w.?]*""" + _SR),
    re.compile(r"""!\s*\w*(?:OK|Ok|ok|Allowed|ALLOWED|Complete|COMPLETE|Done|DONE)\w*\s*\.\s*(?:has|includes)\(\s*[\w.?]*""" + _SR),
]
# What the branch does: something that stops the text being the answer.
EFFECT_RE = re.compile(
    r"\b(?:raise|throw|return|Err\s*\(|Refused|Blocked|Declined|errors\.New|fmt\.Errorf|panic|continue|break|exit|abort|reject|"
    r"Incomplete|fail\w*|Error\s*\(|bail!|anyhow!)"
)
WARN_ONLY_RE = re.compile(r"\b(?:log\w*|warn\w*|print\w*|console\.\w+|logger\.\w+)\b")

# Strict parse of the text: a refusal then ends as an error instead of an answer.
STRICT_PARSE_RE = re.compile(
    r"\bjson\.loads\s*\(|\bJSON\.parse\s*\(|json\.Unmarshal\s*\(|serde_json::from_str|model_validate_json|parse_raw\s*\("
)
# stop_reason copied into something the caller receives = the caller decides.
FORWARD_RE = re.compile(
    r"""(?:finish_reason|finishReason|stopReason|StopReason|stop_reason|provider_finish|finish)["']?\s*(?::|=)(?!=)\s*"""
    r"""[^=\n]*\b(?:stop_reason|stopReason|StopReason)\b(?!\s*(?:==|!=|===|!==))"""
)
CLAUDE_5_RE = re.compile(r"claude-(?:opus|sonnet|fable|haiku|mythos)-5", re.I)

COMMENT_PREFIXES = ("#", "//", "/*", "*", "--", "<!--")


@dataclass
class Site:
    line: int
    label: str
    evidence: list[int] = field(default_factory=list)
    why: str = ""


@dataclass
class Result:
    label: str
    evidence: list[int]
    why: str
    sites: list[Site]

    def as_json(self) -> dict:
        return {
            "label": self.label,
            "evidence": self.evidence,
            "why": self.why,
            "sites": [s.__dict__ for s in self.sites],
        }


def code_lines(text: str, python: bool = False) -> list[str]:
    """The file's lines with comments (and, for Python, triple-quoted string bodies) blanked out.

    Line numbers are kept, so evidence lines point at the original file."""
    if python:
        return _python_code_lines(text)
    out: list[str] = []
    in_doc: str | None = None
    in_block = False
    for raw in text.splitlines():
        s = raw.strip()
        if in_doc:
            out.append("")
            if in_doc in s:
                in_doc = None
            continue
        if in_block:
            out.append("")
            if "*/" in s:
                in_block = False
            continue
        if s.startswith(('"""', "'''")):
            q = s[:3]
            if s.count(q) == 1 or s == q:
                in_doc = q
            out.append("")
            continue
        if s.startswith("/*") and "*/" not in s:
            in_block = True
            out.append("")
            continue
        if s.startswith(COMMENT_PREFIXES):
            out.append("")
            continue
        out.append(raw)
    return out


def _python_code_lines(text: str) -> list[str]:
    out: list[str] = []
    quote: str | None = None
    for raw in text.splitlines():
        line, keep, i = raw, [], 0
        while i < len(line):
            if quote:
                j = line.find(quote, i)
                if j < 0:
                    i = len(line)
                    break
                quote, i = None, j + 3
                continue
            m = re.search(r'"""|\'\'\'|#', line[i:])
            if not m:
                keep.append(line[i:])
                break
            keep.append(line[i : i + m.start()])
            if m.group() == "#":
                if line[i : i + m.start()].count('"') % 2 or line[i : i + m.start()].count("'") % 2:
                    keep.append(line[i + m.start() :])  # '#' inside a normal string
                break
            quote, i = m.group(), i + m.end()
            keep.append('""')
        out.append("".join(keep) if keep else "")
    return out


TEST_SECTION_RE = re.compile(r"^#\[cfg\(test\)\]\s*$|^(?:class\s+\w*Test\w*\s*[(:]|def\s+(?:test_\w+|find_tests)\s*\()")


def _strip_rust_tests(lines: list[str]) -> list[str]:
    """Blank an in-file test section (Rust `#[cfg(test)]`, a top-level Python test class or test function) to
    the end of the file: mock servers and canned responses live there, not the app's own handling."""
    for i, s in enumerate(lines):
        if TEST_SECTION_RE.search(s.strip() if s.startswith("#[") else s):
            return lines[:i] + [""] * (len(lines) - i)
    return lines


def _any(res: list[re.Pattern], s: str) -> bool:
    return any(r.search(s) for r in res)


def find_calls(lines: list[str]) -> list[int]:
    calls = {i for i, s in enumerate(lines) if _any(CALL_RES, s) and not ROUTE_RE.search(s)}
    names = {m.group(1) for s in lines for m in [URL_CONST_RE.search(s)] if m}
    names -= {"url", "path"} if any(re.search(r"\b(?:url|path)\s*=\s*f?[\"']https?://", s) for s in lines) else set()
    if names:
        name_re = re.compile(r"\b(?:" + "|".join(map(re.escape, sorted(names))) + r")\b")
        for i, s in enumerate(lines):
            if HTTP_CALL_RE.search(s) and name_re.search(s) and not URL_CONST_RE.search(s):
                calls.add(i)
    # a URL literal on its own line inside a call that started a line or two above is one call
    out: list[int] = []
    for i in sorted(calls):
        if out and i - out[-1] <= 2:
            continue
        out.append(i)
    return out


def _indent(s: str) -> int:
    return len(s) - len(s.lstrip())


def _branch_body(lines: list[str], i: int, limit: int = 12) -> list[str]:
    """The check line plus the code lines of its branch (deeper indentation), at most `limit` of them."""
    body, base = [lines[i]], _indent(lines[i])
    for s in lines[i + 1 : i + 1 + 4 * limit]:
        if not s.strip():
            continue
        if _indent(s) <= base or len(body) > limit:
            break
        body.append(s)
    return body


def effective_checks(lines: list[str]) -> tuple[list[int], list[int]]:
    """Indexes of stop_reason branches that act on a refusal, and ones that only log it."""
    good, weak = [], []
    for i, s in enumerate(lines):
        if not (_any(REFUSAL_CHECK_RES, s) or _any(ALLOWLIST_RES, s)):
            continue
        if not re.search(r"refusal|" + _SR, s):
            continue
        if REFUSAL_CHECK_RES[-1].search(s) and not _any(REFUSAL_CHECK_RES[:-1], s) and not EFFECT_RE.search(s):
            continue  # "refusal": something in a table, without an effect on the same line
        body = " ".join(_branch_body(lines, i))
        if EFFECT_RE.search(body):
            good.append(i)
        elif WARN_ONLY_RE.search(body):
            weak.append(i)
    return good, weak


def label_site(lines: list[str], start: int, end: int, checks: list[int], file_checks: list[int]) -> Site:
    window = range(start, end)
    text_use = [i for i in window if _any(TEXT_RES, lines[i])]
    if not text_use and STREAMING_CALL_RE.search(lines[start]):
        # SDK streams are often consumed in a separate event handler: look at the whole file
        text_use = [i for i, s in enumerate(lines) if STREAM_RE.search(s)]
        if text_use:
            if file_checks:
                return Site(start + 1, HANDLED, [file_checks[0] + 1, text_use[0] + 1], "stop_reason branch on the stream")
            return Site(start + 1, ACCEPTED, [text_use[0] + 1], "streamed text with no stop_reason branch")
    if not text_use:
        return Site(start + 1, UNKNOWN, [], "no text taken from the response near the call")
    stream = any(STREAM_RE.search(lines[i]) for i in text_use)
    in_win = [k for k in checks if start <= k < end]
    if in_win:
        if stream:
            return Site(start + 1, HANDLED, [in_win[0] + 1, text_use[0] + 1], "stop_reason branch on the stream")
        k = in_win[0]
        early = [
            i for i in range(start, k)
            if re.search(r"\breturn\b|\byield\b", lines[i]) and (_any(TEXT_RES, lines[i]) or i - 1 in text_use or i - 2 in text_use)
        ]
        if early:
            return Site(start + 1, ACCEPTED, [early[0] + 1, k + 1], "text returned before the refusal check")
        return Site(start + 1, HANDLED, [k + 1, text_use[0] + 1], "stop_reason branch before the text is returned")
    if file_checks:
        return Site(start + 1, HANDLED, [file_checks[0] + 1, text_use[0] + 1], "stop_reason branch elsewhere in the file")
    fwd = [i for i in range(max(0, start - 20), end) if FORWARD_RE.search(lines[i])]
    if fwd:
        return Site(start + 1, UNKNOWN, [fwd[0] + 1], "stop_reason handed to the caller")
    after = range(text_use[0], min(end, text_use[0] + 20))
    parse = [i for i in after if STRICT_PARSE_RE.search(lines[i])]
    if parse and not stream:
        return Site(start + 1, ERRORED, [text_use[0] + 1, parse[0] + 1], "text strictly parsed, failure is an error")
    return Site(start + 1, ACCEPTED, [text_use[0] + 1], "text used with no stop_reason branch")


FUNC_DEF_RE = re.compile(
    r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:export\s+)?(?:async\s+)?(?:def|fn|func|function)\s+(?:\([^)]*\)\s*)?(\w+)"
    r"|^\s*(?:private\s+|public\s+|protected\s+|static\s+|async\s+)*(\w+)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^={]+)?\{\s*$"
)
NOT_NAMES = {"if", "for", "while", "switch", "catch", "return", "function", "constructor"}


def enclosing_function(lines: list[str], i: int) -> tuple[int, str] | None:
    for j in range(i, max(-1, i - 25), -1):
        m = FUNC_DEF_RE.search(lines[j])
        if m:
            name = m.group(1) or m.group(2)
            if name and name not in NOT_NAMES:
                return j, name
    return None


def caller_lines(lines: list[str], name: str, def_line: int) -> list[int]:
    call = re.compile(r"(?:\.|\b)" + re.escape(name) + r"\s*(?:::<[^>]*>)?\s*\(")
    return [i for i, s in enumerate(lines) if i != def_line and call.search(s) and not FUNC_DEF_RE.search(s)]


API_HINT_RE = re.compile(
    r"anthropic-version|anthropic_version|api\.anthropic\.com|/v1/messages|\bnew\s+Anthropic\s*\(|"
    r"\b(?:Async)?Anthropic(?:Bedrock|Vertex)?\s*\(|anthropic\.NewClient|AnthropicClient\b"
)


def file_level(lines: list[str], good: list[int]) -> Result | None:
    """Fallback when no call site could be followed to its text (v2): decide on the file as a whole.

    Needs evidence of a Claude API client in code and text taken from a response somewhere in the file."""
    hints = [i for i, s in enumerate(lines) if API_HINT_RE.search(s)]
    text_use = [i for i, s in enumerate(lines) if _any(TEXT_RES, s)]
    if not hints or not text_use:
        return None
    site = lambda lab, ev, why: Result(lab, ev, why + " (file level)", [Site(hints[0] + 1, lab, ev, why)])
    if good:
        return site(HANDLED, [good[0] + 1, text_use[0] + 1], "stop_reason branch that acts")
    fwd = [i for i, s in enumerate(lines) if FORWARD_RE.search(s)]
    if fwd:
        return site(UNKNOWN, [fwd[0] + 1], "stop_reason handed to the caller")
    stream = any(STREAM_RE.search(lines[i]) for i in text_use)
    parse = [i for t in text_use[:3] for i in range(t, min(len(lines), t + 20)) if STRICT_PARSE_RE.search(lines[i])]
    if parse and not stream:
        return site(ERRORED, [text_use[0] + 1, parse[0] + 1], "text strictly parsed, failure is an error")
    return site(ACCEPTED, [text_use[0] + 1], "text used with no stop_reason branch")


def detect(text: str, python: bool = False, path: str = "") -> Result:
    lines = code_lines("\n".join(_strip_rust_tests(text.splitlines())), python=python)
    emit = [i for i, s in enumerate(lines) if EMIT_RE.search(s)]
    if emit or (any(SERVER_RE.search(s) for s in lines) and any("/v1/messages" in s for s in lines)):
        ev = [emit[0] + 1] if emit else []
        return Result(UNKNOWN, ev, "emits Messages API responses or serves HTTP itself (mock, gateway or translator)", [])
    if any(ROUTE_RE.search(s) for s in lines):
        i = next(i for i, s in enumerate(lines) if ROUTE_RE.search(s))
        return Result(UNKNOWN, [i + 1], "serves /v1/messages itself (proxy or gateway)", [])
    calls = find_calls(lines)
    if not calls:
        good, _weak = effective_checks(lines)
        whole = None if NO_GUESS_PATH_RE.search(path) else file_level(lines, good)
        return whole or Result(UNKNOWN, [], "no Messages API call in code", [])
    raw = [i for i in calls if RETURN_RAW_RE.search(lines[i])]
    good, _weak = effective_checks(lines)
    sites: list[Site] = []
    for n, c in enumerate(calls):
        end = min(len(lines), c + WINDOW, calls[n + 1] if n + 1 < len(calls) else len(lines))
        if c in raw:
            sites.append(Site(c + 1, UNKNOWN, [c + 1], "raw response returned to the caller"))
            continue
        site = label_site(lines, c, end, good, good)
        if site.label == UNKNOWN and site.why.startswith("no text"):
            # the call sits in a small HTTP helper: judge the helper's callers instead (one level)
            fn = enclosing_function(lines, c)
            if fn:
                for k in caller_lines(lines, fn[1], fn[0])[:8]:
                    sub = label_site(lines, k, min(len(lines), k + 40), good, good)
                    if sub.label != UNKNOWN:
                        sub.why += f" (via helper {fn[1]}() at line {fn[0] + 1})"
                        sites.append(sub)
        sites.append(site)
    decided = [s for s in sites if s.label != UNKNOWN]
    if not decided and not any(s.why.startswith(("raw response", "stop_reason handed")) for s in sites):
        whole = None if NO_GUESS_PATH_RE.search(path) else file_level(lines, good)
        if whole:
            return whole
    if not decided:
        s = sites[0]
        return Result(UNKNOWN, s.evidence, s.why, sites)
    worst = max(decided, key=lambda s: SEVERITY[s.label])
    return Result(worst.label, worst.evidence, worst.why, sites)


def main(argv: list[str]) -> int:
    frame, splits, files, out = argv[1], set(argv[2].split(",")), Path(argv[3]), Path(argv[4])
    units = [u for u in json.load(open(frame))["units"] if u["split"] in splits]
    res = {}
    for u in units:
        p = files / f"{u['id']}.txt"
        if not p.exists():
            res[u["id"]] = {"label": UNKNOWN, "evidence": [], "why": "file not fetched", "sites": []}
            continue
        res[u["id"]] = detect(p.read_text(errors="replace"), python=u["path"].endswith(".py"), path=u["path"]).as_json()
    out.write_text(json.dumps({"detector": "detect.py", "splits": sorted(splits), "labels": res}, indent=1))
    from collections import Counter
    print(Counter(v["label"] for v in res.values()), file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
