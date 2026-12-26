# refusal-replay

A local stand-in for the Anthropic Messages API that sends back classifier refusals and server-side fallbacks
in the shapes the docs describe, streaming included. It also replays `schema_enforcement_failed`, the stop reason models
later than Claude 5.5 use when an answer doesn't match your JSON schema. Point your app at it and you can see what your code does
when Claude 5.x declines, without an API key and without trying to trigger a real refusal.

Why bother: a refusal comes back as **HTTP 200**. Your error handler never sees it. Before any output the
`content` array is empty, so `content[0].text` crashes. Partway through, you get a cut-off answer, and on a
stream that text is already on screen. If the code doesn't check `stop_reason`, the user gets half an answer
that looks like a whole one.

## Run it

```bash
npm ci
npm start                       # http://127.0.0.1:4010, scenario "ok"
REPLAY_SCENARIO='refuse;at=mid' REPLAY_DELAY_MS=120 npm start   # slow stream that gets cut off
```

Then point the official SDK at it:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:4010 ANTHROPIC_API_KEY=replay node your-app.js
```

## Pick what happens

Per request with the `x-replay-scenario` header, or queue several for a multi-turn test:

```bash
curl -X POST localhost:4010/_replay/queue -d '{"scenarios":["refuse;at=mid","ok"]}'
curl localhost:4010/_replay/requests     # what your client actually sent (e.g. did it drop the refused turn?)
```

| Scenario | What you get |
|---|---|
| `ok` | Normal answer, `stop_reason: "end_turn"`. If the request has a JSON output format, the text is sample JSON that fits it |
| `refuse` | Refusal before any output: `content: []`, category `cyber` |
| `refuse;at=mid` | Part of an answer, then the refusal (on a stream: text deltas, then `message_delta` with `stop_reason: "refusal"`) |
| `refuse;at=after_tool` | A complete `tool_use` block, then the refusal. A loop that runs tools by looking at `content` would run it |
| `refuse;at=in_tool` | On a stream, the refusal cuts a `tool_use` block's JSON off. Server-side fallback doesn't retry this |
| `refuse;category=null` | No named category: `category` and `explanation` are both `null` |
| `schema_fail` | `stop_reason: "schema_enforcement_failed"` with empty `content`. Needs a request with a JSON output format or a `strict: true` tool |
| `schema_fail;at=cut` | The start of a JSON answer, built from your own schema, cut so it can't parse |
| `schema_fail;at=after_tool` | One valid strict tool call stays, a later one was dropped. Running the first one is the bug |
| `schema_fail;at=in_tool` | On a stream, a strict call whose block never closes; without a stream, no call at all |
| `schema_fail;models=any` | Also answer for Claude 5.5 and earlier, which never return this in reality |
| `refuse;category=some_new_value` | A category your code has never seen (the docs say new values can appear) |

With `fallbacks` and `anthropic-beta: server-side-fallback-2026-07-01` on the request, the server plays the
fallback chain:

| Option | Meaning |
|---|---|
| `then=accept` (default) | The fallback model answers. You get a `fallback` block and `usage.iterations` |
| `then=refuse,accept` | First fallback declines too, second one answers |
| `then=overloaded` | The fallback model is busy, so the refusal comes back with `stop_details.recommended_model` |
| `to=claude-opus-5-5` | Route for `fallbacks: "default"` where the docs don't publish one |

Rules it enforces with a 400, all taken from the docs: `"default"` needs the `-2026-07-01` beta, 1 to 3 list
entries, only permitted fallback models, only `model/max_tokens/thinking/output_config/speed` in an entry, no
list on Claude Haiku 5.5, no `fallback_credit_token` together with `fallbacks`. Claude Opus 5.6 and Sonnet 5.6
never fall back on `general_harms` or `reasoning_extraction`. Every rule, and every place where the docs say
nothing and I had to pick, is listed with its doc line in [Wire spec](#wire-spec-classifier-refusals-and-server-side-fallback) below.

## What the tests prove

`npm run check` runs 70 Vitest tests with `@anthropic-ai/sdk` 1.24.0 and 14 pytest tests with `anthropic`
2.24.0, all over real HTTP. A few of the things they pin down:

- A naive reader (`join text blocks`) returns the cut-off sentence; checking `stop_reason` first returns nothing.
- On a stream with a mid-answer fallback, the wire `message_start` names the model that declined. The TS SDK's
  `finalMessage()` fixes `model` from the `fallback` block; a hand-written SSE parser doesn't.
- `parse()` throws on JSON that was cut short, without naming the stop reason, and returns a null `parsed_output` when the
  answer is empty. A check for `refusal` alone lets both through.
- The SDK's client-side `betaRefusalFallbackMiddleware` retries on the fallback model with the credit token
  (sent in the `{token, mode}` form).

It is a replay, not a model: the text is fixed, token counts are rough (`chars / 4`), and it says nothing
about how often real refusals happen.

## The census (census/)

How much public code would show a declined answer as a normal one? `census/` measures that from source code
only. It says nothing about how often Claude refuses; I have no API key and measured no refusal rates.

**Frame.** Sourcegraph public search on 2026-12-22: files that name a `claude-*-5…` model ID and call the
Messages API, no forks, no archived repos, no test/mock/example paths, nothing from the `anthropics` org.
1059 files from 622 repos, one file per repo by seeded hash, 616 units (`census/data/frame.json`).

**Labels**, one per unit, worst call site wins:

| Label | Meaning |
|---|---|
| `handled` | Branches on `stop_reason` (an explicit `"refusal"` check or an allowlist that errors) before the text is used. Checking only `max_tokens` doesn't count |
| `ignored_text_accepted` | No such branch; the text, empty or cut off, goes on as the answer |
| `ignored_but_error` | No branch, but both the empty and the cut-off case end in an error |
| `unknown` | Can't tell from the file: raw response or `stop_reason` handed to the caller, pass-through proxies, mocks, model lists |

A refusal check that only logs, or that runs after the first text block has already been returned, counts as ignored.

**How the detector was kept honest.** The labelling rules were written down before any detector code. The
detector was built on dev units only, frozen, and scored once on labels that a separate reviewer made blind.
The first version missed careful code (`handled` recall 1/6) and was thrown away; that held-out set was then
treated as spent. Version 2 (git tag `detector-v2`) scored 31/40 exact on a fresh blind held-out set, `handled`
precision and recall 7/8 (`census/data/detector-v2-heldout2-score.txt`).

**Result** (`census/data/census-report.json`): 238 of 496 census units are decidable. 144/238 (60.5%, Wilson
95% CI 54.2–66.5%) have no stop_reason check that stops a refusal being used as a normal answer; 130 of those
pass the empty or cut-off text on as the answer. A second blind reviewer re-labelled 40 decided units and
found 72% ignored, so 60.5% is on the low side (`census/data/detector-v2-verify-score.txt`).

```sh
python3 census/fetch.py census/data/frame.json dev,heldout,census census/data/files   # files at their pinned commits
python3 census/detect.py census/data/frame.json census census/data/files out.json      # label each unit
python3 census/report.py census/data/frame.json census/data/splits-v2.json \
  census/data/detector-v2-census.json census/data/files report.json                    # shares + Wilson CIs
.venv/bin/python -m pytest -q census/tests                                             # detector rule tests
```

### Second reading: schema failures (census/schema/)

Same 616 files, a different question: if Claude 5.6 answers with `schema_enforcement_failed`, what does the code do? No detector
here. The rules (`protocol.txt`) and the candidate list were committed first, then AI agents read every candidate, and a separate
one labelled a seeded third blind (28/28 on class; it is the same model with the same rules, so shared mistakes are possible).

86 files send Claude a JSON schema or a strict tool; 66 can be decided from the file:

| Outcome | Files |
|---|---|
| Stops the bad answer on purpose (check, retry or clear error) | 40 |
| Crashes on it by accident | 10 |
| Passes it on: 5 act on it in the same file, 11 hand it to another file unmarked | 16 |

22 of the 66 have a stop_reason check that covers a value they have never seen, and one more names this value. 30 check for
`refusal` by name and miss this one; 12 of those still stop the bad answer later, because it fails to parse.
`python3 census/schema/report.py` prints every count with its interval; `labels.json` has the line numbers. The `stop_check` and
`where` fields were added after labelling, from those lines, and are not part of the blind agreement; another agent re-read all 66 files for
them. Its corrections are marked `corrected`.

Unit files are not committed; `fetch.py` downloads them again from the pinned commits.

## Wire spec: classifier refusals and server-side fallback

Every rule the replay server implements, with the doc line it comes from. Sources are the raw markdown of
platform.claude.com docs, saved locally under `docs/sources/` (only the URL list and hashes are committed) (fetch time in `FETCHED_AT`, hashes in `SHA256SUMS`).
Citations are `file:line` in that folder. Anything the docs do not state is marked **ASSUMPTION** and kept
out of the census claims.

Models with classifier refusals (`refusals-and-fallback.md:6-18`): fable-5-2, mythos-5-2, fable-5-1, mythos-5-1,
fable-5, mythos-5, opus-5-6, opus-5-5, opus-5, sonnet-5-6, sonnet-5-5, haiku-5-5.

### R1. Non-streaming refusal

- HTTP **200**, not an error, so retry/error handlers do not see it (`refusals-and-fallback.md:56`).
- `stop_reason: "refusal"`, `stop_details: {type:"refusal", category, explanation}` (`refusals-and-fallback.md:64-80`).
- Before any output: `content: []` (`refusals-and-fallback.md:70`, `reference__responses.md:51`).
- Partway: `content` holds the blocks produced before the refusal; they are incomplete and must be discarded
  (`reference__responses.md:52`).
- A refusal can come after a complete `tool_use` block and then replaces `stop_reason: "tool_use"`
  (`reference__responses.md:54`).
- `category` and `explanation` can both be `null`; that is final (`reference__responses.md:40`).
- `stop_details` is `null` for every other stop reason (`reference__responses.md:43`).
- Detection rule: check `stop_reason`, not `content`/`category`/`explanation` (`reference__responses.md:39`).

### R2. Streaming refusal

- `stop_reason` and `stop_details` arrive in `message_delta.delta` (`reference__responses.md:55`).
- No error event; stream closes normally; already-sent text is not withdrawn (`handle-streaming-refusals.md:55`).
- Exact tail (`handle-streaming-refusals.md:60-70`):
  `content_block_stop` → `message_delta {delta:{stop_reason:"refusal",stop_sequence:null,stop_details:{...}},usage:{output_tokens:N}}` → `message_stop`.
- `message_start` shape (`streaming.md:616-617`). ASSUMPTION: we also include `stop_details: null` inside
  `message_start.message` (the SDK types have the field; the doc sample omits it). Tests pass either way.

### R3. Categories

- Values: `cyber`, `cryptanalysis`, `bio`, `frontier_llm`, `reasoning_extraction`, `general_harms`, or `null`;
  "more values can be added", so code must accept unknown values (`reference__categories.md:33-55`).
- Sonnet 5.6 and Fable 5.2 can return all six (`reference__categories.md:50,55`).

### R4. Server-side fallback request rules (beta)

- Header `anthropic-beta: server-side-fallback-2026-07-01` (`server-side-fallback.md:7,24`).
- `"default"`: accepted with `-2026-07-01`, **400** with `-2026-06-01` (`server-side-fallback__requests.md:78`).
- List: accepted with both (`server-side-fallback__requests.md:79`). Any other `server-side-fallback-*` beta → 400
  (`server-side-fallback__requests.md:85`).
- ASSUMPTION: `fallbacks` with **no** server-side-fallback beta → 400 (docs say "the beta alone changes nothing",
  `:28`, but not what the field without the beta does). Replay returns 400; marked in the response message.
- List: 1–3 entries else 400 (`:44`); distinct and different from the requested model (`:47`); each in the
  requested model's permitted list (`:48`, table `reference__fallback-models.md:31-41`); entry keys limited to
  `model,max_tokens,thinking,output_config,speed`, other keys → 400 (`:49`).
- Haiku 5.5: no server-side fallback; `"default"` → stays declined, a list → 400 (`reference__fallback-models.md:48`).
- Batches: `fallbacks` not accepted; 400 at batch create with the beta (`reference__responses.md:79`). (Replay
  does not implement Batches; this is listed for the census only.)
- `fallbacks` + `fallback_credit_token` in the same request → not accepted (`server-side-fallback__requests.md`, Other features table).
- Error envelope: `{"type":"error","error":{"type":"invalid_request_error","message":...}}` (`api__errors.md:13,93`).
  ASSUMPTION: error message wording is ours.

### R5. Default routing (only what is published)

- Opus 5.6 → `cryptanalysis` to opus-5-5 (`reference__categories.md:87`).
- Sonnet 5.6 → `cyber`,`frontier_llm` to sonnet-5; `bio`,`cryptanalysis` to sonnet-5-5; no other category
  (`reference__fallback-models.md:56`).
- Sonnet 5.5 → `cyber`,`frontier_llm` to sonnet-5 only (`reference__fallback-models.md:56`).
- Opus 5 → `cyber` to opus-4-8 (skill reference `model-migration.md` "cyber-category refusals go to Claude Opus 4.8").
- `reasoning_extraction` never has a route (`server-side-fallback__requests.md:35`); on 5.6 models
  `general_harms` and `reasoning_extraction` are never retried even with a list (`server-side-fallback__responses.md:143`).
- ASSUMPTION: for unpublished (model, category) pairs under `"default"`, replay uses the scenario's explicit
  `to=` or else returns the refusal unchanged. It never invents a route.

### R6. Fallback response shapes

- `fallback` block: `{type:"fallback", from:{model}, to:{model}, trigger:{type:"refusal", category}}`
  (`server-side-fallback.md:439-445`).
- `usage.iterations`: one `{type:"message", model, input_tokens, output_tokens, cache_read_input_tokens,
  cache_creation_input_tokens}` per declining model, then `{type:"fallback_message", ...}`
  (`server-side-fallback.md:456-475`). Top-level `model` = model that produced the message.
- Non-streaming: fallback blocks first, then fallback content; after a mid-output refusal the first model's
  output is omitted (still in `iterations`) (`server-side-fallback__responses.md:89`).
- Streaming, pre-output: `message_start` names the **fallback** model; `fallback` block, then the answer
  (`server-side-fallback__responses.md:97`).
- Streaming, partway: `message_start` names the **requested** model; the open block closes, the `fallback`
  block arrives, the fallback model continues (`:98`). The fallback block is `content_block_start` +
  `content_block_stop`, no deltas (`:100`). The final `message_delta` carries the `fallback_message` iteration (`:102`).
- Every model declined: one fallback block per handover, `stop_reason: "refusal"` (`server-side-fallback__responses.md` table "Which model answered").
- No fallback runs (refusal returned, `stop_details.recommended_model`): fallback model rate-limited/overloaded →
  that model; no route / open tool_use block in a stream → `null` (`server-side-fallback__responses.md:135-141`).
- `recommended_model` present only when the request set `fallbacks` (`reference__responses.md:45`).
- A refusal in a stream while a `tool_use` block is open is **not** retried; its input can be cut off (`:109`).

### R7. Fallback credit fields

- `fallback_credit_token` and `fallback_has_prefill_claim` appear in `stop_details` only with a fallback-credit
  beta (`reference__responses.md:44`); both server-side-fallback betas count as credit betas (`requests.md:85`).
- Haiku 5.5 has no fallback credit (`reference__fallback-models.md:48`) → replay emits `fallback_credit_token: null`.
- ASSUMPTION: token format is opaque; replay emits `fct_replay_<hex>`.

### Schema failures (`schema_enforcement_failed`)

Pages fetched again on 2026-12-26, saved under `docs/sources/1226/`; T = `build-with-claude_structured-outputs_troubleshooting.md`,
S = `agents-and-tools_tool-use_strict-tool-use.md`, E = `build-with-claude_structured-outputs_earlier-models.md`,
M = `models_opus-5-6_migration-guide.md`, C = `build-with-claude_thinking_reference_configuration.md`.

- **S1.** HTTP 200, `stop_reason: "schema_enforcement_failed"`, `stop_details: null`; on a stream `message_delta` carries it (T:384).
  The docs call it rare (T:101).
- **S2.** `content` can be empty, and the JSON can be cut short or absent (T:385). The docs' own test schema
  gives only thinking or nothing (T:422); `at=empty` replays the second. ASSUMPTION: on a stream a cut *text* block still gets its `content_block_stop`; the docs only describe an
  open block for strict tools.
- **S3.** A strict call that doesn't match is left out, with the calls after it; earlier calls can stay (T:387).
- **S4.** On a stream that call's block can stay open: no `content_block_stop`, input cut short, no block after it (S:477).
  Not replayed: the variant where the stream ends in an `error` event (S:477), Amazon Bedrock's 400 (T:393) and batches (T:395).
- **S5.** Python and TypeScript `parse()` raise on cut JSON and the error doesn't name the stop reason; with no text block
  `parsed_output` is `None`/`null` (T:402-403). Tested with both SDKs.
- **S6.** The rule to follow: JSON only at `end_turn`, strict tools only at `tool_use` (T:41), otherwise discard and send again (T:103).
- **S7.** ASSUMPTION: the replayed JSON is a small sample built from your request's schema, cut at about 60%.
- **S8.** Claude 5.5 and every earlier model never return it (E:41,47), so the replay answers 400 for those unless you add `models=any`.
- **S9.** Requests Opus 5.6 rejects with a 400, checked by the replay for the two 5.6 models: `tool_choice` `any`/`tool` (M:1051),
  `thinking` `disabled`/`enabled`/`between_tools` (M:362,594,624), a prefilled assistant turn (M:1409), sampling parameters
  (C:168-175: on API version 2023-06-01 only `temperature: 1` or `top_p: 0.99` pass; on 2026-10-21 none do).
  Most of these already fail on other models newer than 4.6. Sonnet 5.6 has the same rules
  (`models_sonnet-5-6_migration-guide.md:102-106`). ASSUMPTION: the wording of the sampling and prefill errors is ours.

### What the census checks (derived from R1, R2, R6)

A call site **handles** refusals if, before it uses response text, it branches on `stop_reason == "refusal"`
(or an SDK fallback middleware/`fallbacks` param that still surfaces `stop_reason`). Reading `content[0].text`,
joining text deltas, or returning `.text` without that branch means **ignored**: on a mid-stream refusal the
user gets a cut-off answer presented as complete (R1 partway, R2).

## License

MIT
