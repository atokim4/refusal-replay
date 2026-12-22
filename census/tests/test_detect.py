"""Rule tests for census/detect.py on small synthetic snippets (not census data)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from detect import ACCEPTED, ERRORED, HANDLED, UNKNOWN, code_lines, detect  # noqa: E402


def lab(src: str, py: bool = False) -> str:
    return detect(src, python=py).label


def test_python_refusal_check_before_text_is_handled():
    src = '''
r = client.messages.create(model="claude-opus-5-6", max_tokens=10, messages=m)
if r.stop_reason == "refusal":
    raise Declined()
return "".join(b.text for b in r.content if b.type == "text")
'''
    assert lab(src, py=True) == HANDLED


def test_python_no_check_text_accepted():
    src = '''
r = client.messages.create(model="claude-opus-5-6", max_tokens=10, messages=m)
return r.content[0].text
'''
    res = detect(src, python=True)
    assert res.label == ACCEPTED and res.evidence == [3]


def test_max_tokens_only_is_not_handled():
    src = '''
r = client.messages.create(model="claude-sonnet-5-6", max_tokens=10, messages=m)
if r.stop_reason == "max_tokens":
    raise Truncated()
return r.content[0].text
'''
    assert lab(src, py=True) == ACCEPTED


def test_allowlist_that_only_logs_is_not_handled():
    src = '''
r = client.messages.create(model="claude-sonnet-5-6", max_tokens=10, messages=m)
answer = "".join(block.text for block in r.content if block.type == "text")
if r.stop_reason not in ("end_turn", "stop_sequence"):
    logger.warning("maybe incomplete")
return answer
'''
    assert lab(src, py=True) == ACCEPTED


def test_ts_allowlist_throw_is_handled():
    src = '''
const body = await client.messages.create({ model: "claude-opus-5-6", max_tokens: 9, messages });
if (body.stop_reason !== "end_turn") {
  throw new Error(`stopped: ${body.stop_reason}`)
}
const text = body.content.find((block) => block.type === "text")?.text
'''
    assert lab(src) == HANDLED


def test_go_text_returned_before_refusal_check_is_accepted():
    src = '''
func chat() (string, error) {
	req, _ := http.NewRequest("POST", "https://api.anthropic.com/v1/messages", body)
	for _, block := range result.Content {
		if block.Type == "text" && block.Text != "" {
			return block.Text, nil
		}
	}
	if result.StopReason == "refusal" {
		return "", errors.New("declined")
	}
}
'''
    res = detect(src)
    assert res.label == ACCEPTED and "before the refusal check" in res.why


def test_strict_json_parse_is_error_path():
    src = '''
try:
    response = client.messages.create(model="claude-sonnet-5-5", max_tokens=64, messages=m)
    text = "".join(block.text for block in response.content if block.type == "text")
    data = json.loads(text)
except Exception as e:
    print(e)
'''
    assert lab(src, py=True) == ERRORED


def test_forwarding_stop_reason_is_unknown():
    src = '''
body = client.messages.create(model="claude-opus-5-5", max_tokens=64, messages=m)
text = "".join(b["text"] for b in body["content"] if b["type"] == "text")
return {"content": text, "finish_reason": body.get("stop_reason")}
'''
    assert lab(src, py=True) == UNKNOWN


def test_proxy_route_is_unknown():
    src = '''
app.post("/v1/messages", async (c) => {
  const upstream = await fetch("https://api.anthropic.com/v1/messages", { method: "POST" })
  return new Response(upstream.body)
})
'''
    assert lab(src) == UNKNOWN


def test_model_list_only_is_unknown():
    assert lab('export const MODELS = ["claude-opus-5-6", "claude-sonnet-5-6"]\n') == UNKNOWN


def test_call_in_comment_or_prompt_string_is_ignored():
    src = '''
PROMPT = """
Call client.messages.create(...) and print content[0].text
"""
# r = client.messages.create(model="claude-opus-5-6")
'''
    assert lab(src, py=True) == UNKNOWN
    assert code_lines(src, python=True)[2] == ""


def test_url_constant_used_by_fetch_is_a_call():
    src = '''
const URL = "https://api.anthropic.com/v1/messages";
export async function ask(q) {
  const r = await fetch(URL, { method: "POST", body: JSON.stringify({ model: "claude-haiku-5-5" }) });
  const j = await r.json();
  return j.content[0].text;
}
'''
    assert lab(src) == ACCEPTED


def test_streaming_handler_with_refusal_branch_is_handled():
    src = '''
stream := client.Messages.NewStreaming(ctx, params)
handle(stream)

func onEvent(event Event) {
	switch event.Type {
	case "content_block_delta":
		w.Write(event.Delta.Text)
	case "message_delta":
		if event.Delta.StopReason == anthropic.StopReasonRefusal {
			w.Incomplete("refusal")
		}
	}
}
'''
    assert lab(src) == HANDLED


def test_streaming_without_final_check_is_accepted():
    src = '''
const stream = client.messages.stream({ model: "claude-opus-5-6", max_tokens: 99, messages });
stream.on("text", (t) => process.stdout.write(t));
await stream.finalMessage();
'''
    assert lab(src) == ACCEPTED


def test_helper_callers_are_judged():
    src = '''
fn post(&self, body: &Body) -> Result<Resp> {
    let url = format!("{}/v1/messages", self.base);
    self.http.post(url).json(body).send()
}

fn complete(&self) -> Result<String> {
    let resp = self.post(&body)?;
    let text = resp.content.iter().filter_map(|c| match c { Content::Text { text } => Some(text), _ => None }).collect();
    Ok(text)
}
'''
    assert lab(src) == ACCEPTED


def test_worst_call_site_wins():
    src = '''
a = client.messages.create(model="claude-opus-5-6", max_tokens=1, messages=m)
if a.stop_reason == "refusal":
    raise X()
x = a.content[0].text
''' + "\n" * 210 + '''
b = client.messages.create(model="claude-opus-5-6", max_tokens=1, messages=m)
y = b.content[0].text
'''
    # the second site has no branch of its own, but the file has a refusal branch: helper assumption -> handled
    assert lab(src, py=True) == HANDLED


def test_rust_test_module_mock_is_ignored():
    src = '''
fn chat() {}
#[cfg(test)]
mod tests {
    fn mock() { Mock::given(method("POST")).and(path("/v1/messages")); let t = resp.content[0].text; }
}
'''
    assert lab(src) == UNKNOWN


def test_mock_server_emitting_wire_events_is_unknown():
    src = '''
const server = createServer((req, res) => {
  if (req.url === "/v1/messages") {
    write({ type: "message_start", message: { content: [] } })
    write({ type: "content_block_delta", delta: { type: "text_delta", text: c.text } })
  }
})
'''
    assert lab(src) == UNKNOWN


def test_python_test_section_is_ignored():
    src = '''
r = client.messages.create(model="claude-opus-5-6", max_tokens=5, messages=m)
if r.stop_reason == "refusal":
    raise Refused()
out = r.content[0].text


def find_tests():
    fake = {"type": "message_start", "message": {}}
'''
    assert lab(src, py=True) == HANDLED


def test_rust_match_arm_mapping_refusal_to_variant_is_handled():
    src = '''
let resp = client.post(format!("{}/v1/messages", base)).send().await?;
let stop = match body.stop_reason.as_deref() {
    Some("refusal") => Stop::Refused(category),
    _ => Stop::Done,
};
let text = body.content.iter().filter_map(|c| match c { Content::Text { text } => Some(text), _ => None });
'''
    assert lab(src) == HANDLED


def test_csharp_sdk_allowlist_is_handled():
    src = '''
var response = await client.Beta.Messages.Create(new() { Model = "claude-opus-5-6" });
if (response.StopReason != "end_turn")
    throw new InvalidOperationException("stopped");
var text = string.Concat(response.Content.Select(x => x.Value).OfType<BetaTextBlock>().Select(x => x.Text));
'''
    assert lab(src) == HANDLED


def test_optional_chained_delta_text_is_stream_text():
    src = '''
const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body });
for await (const json of events(res)) {
  const content = json.delta?.text;
  if (content) onContent(content);
}
'''
    assert lab(src) == ACCEPTED


def test_tool_use_inequality_is_not_an_allowlist():
    src = '''
const body = await client.messages.create({ model: "claude-opus-5-6", max_tokens: 9, messages, tools });
if (body.stop_reason !== "tool_use") {
  return body.content.filter((c) => c.type === "text").map((c) => c.text).join("")
}
'''
    assert lab(src) == ACCEPTED


def test_ts_string_array_type_is_not_text_use():
    assert lab('const KEY = "x"; fetch("https://api.anthropic.com/v1/messages");\nconst input: ("text"|"image")[] = ["text"];\n') == UNKNOWN
