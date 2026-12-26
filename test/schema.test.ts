// schema_enforcement_failed end to end: official @anthropic-ai/sdk against the replay server over real HTTP.
import Anthropic from '@anthropic-ai/sdk';
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { canFailSchema, cutJson, sample } from '../src/schema.ts';

let server: ReturnType<typeof serve>;
let baseURL = '';
beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = serve({ fetch: createApp().fetch, port: 0, hostname: '127.0.0.1' }, () => resolve());
  });
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const client = (scenario?: string) =>
  new Anthropic({ apiKey: 'replay', baseURL, maxRetries: 0, defaultHeaders: scenario ? { 'x-replay-scenario': scenario } : {} });

const SCHEMA = {
  type: 'object',
  properties: { name: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
  required: ['name', 'tags'],
  additionalProperties: false,
} as const;
const base = { model: 'claude-opus-5-6', max_tokens: 256, messages: [{ role: 'user' as const, content: 'Extract the name: John Smith wants a demo.' }] };
const json = { ...base, output_config: { format: { type: 'json_schema' as const, schema: SCHEMA } } };
const tools = { ...base, tools: [{ name: 'refund', strict: true, input_schema: { ...SCHEMA, required: [...SCHEMA.required] } }] };
const firstText = (m: Anthropic.Message) => m.content.find((b) => b.type === 'text')?.text;

describe('JSON output that fails its schema (S1, S2)', () => {
  it('healthy baseline: ok returns JSON that fits the request schema', async () => {
    const m = await client().messages.create(json);
    expect(m.stop_reason).toBe('end_turn');
    expect(JSON.parse(firstText(m)!)).toEqual({ name: 'sample text', tags: ['sample text'] });
  });

  it('empty: HTTP 200, no content, stop_details null', async () => {
    const m = await client('schema_fail').messages.create(json);
    expect(m.stop_reason).toBe('schema_enforcement_failed');
    expect(m.content).toEqual([]);
    expect(m.stop_details).toBeNull();
  });

  it('cut: the text is the start of the answer and does not parse', async () => {
    const m = await client('schema_fail;at=cut').messages.create(json);
    expect(m.stop_reason).toBe('schema_enforcement_failed');
    expect(firstText(m)).toMatch(/^\{"name":"sample text"/);
    expect(() => JSON.parse(firstText(m)!)).toThrow(SyntaxError);
  });

  it('a check for refusal alone lets the cut answer through', async () => {
    const m = await client('schema_fail;at=cut').messages.create(json);
    const shown = m.stop_reason === 'refusal' ? null : firstText(m);
    expect(shown).toBeTruthy();
  });

  it('parse(): throws on cut JSON without naming the stop reason; empty gives parsed_output null and no error', async () => {
    const parsed = { ...base, output_config: { format: jsonSchemaOutputFormat(SCHEMA) } };
    const err = await client('schema_fail;at=cut').messages.parse(parsed).then(() => null, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Anthropic.AnthropicError);
    expect(err!.message).not.toContain('schema_enforcement_failed');
    const m = await client('schema_fail').messages.parse(parsed);
    expect(m.parsed_output).toBeNull();
    expect(m.stop_reason).toBe('schema_enforcement_failed');
  });

  it('stream: text arrives first, the stop reason only in message_delta', async () => {
    const stream = client('schema_fail;at=cut').messages.stream(json);
    let shown = '';
    stream.on('text', (t) => (shown += t));
    const final = await stream.finalMessage();
    expect(shown.startsWith('{"name"')).toBe(true);
    expect(final.stop_reason).toBe('schema_enforcement_failed');
    expect(final.stop_details).toBeNull();
  });
});

describe('strict tool calls (S3, S4)', () => {
  it('after_tool: an earlier matching call stays, though the answer must be thrown away', async () => {
    const m = await client('schema_fail;at=after_tool').messages.create(tools);
    expect(m.stop_reason).toBe('schema_enforcement_failed');
    expect(m.content).toMatchObject([{ type: 'tool_use', name: 'refund', input: { name: 'sample text' } }]); // a loop keyed on content runs it
  });

  it('in_tool without streaming: the failed call is left out', async () => {
    expect((await client('schema_fail;at=in_tool').messages.create(tools)).content).toEqual([]);
  });

  it('in_tool on a stream: the block never gets content_block_stop and its JSON is cut', async () => {
    const res = await fetch(`${baseURL}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-replay-scenario': 'schema_fail;at=in_tool' },
      body: JSON.stringify({ ...tools, stream: true }),
    });
    const events = [...(await res.text()).matchAll(/^data: (.+)$/gm)].map((x) => JSON.parse(x[1]!));
    const names = events.map((e) => e.type);
    expect(names).toContain('content_block_start');
    expect(names).not.toContain('content_block_stop');
    expect(names.slice(-2)).toEqual(['message_delta', 'message_stop']);
    const input = events.filter((e) => e.type === 'content_block_delta').map((e) => e.delta.partial_json).join('');
    expect(() => JSON.parse(input)).toThrow(SyntaxError);
  });

  it('in_tool through the SDK stream helper: the final message ends with an incomplete tool_use', async () => {
    const m = await client('schema_fail;at=in_tool').messages.stream(tools).finalMessage();
    expect(m.stop_reason).toBe('schema_enforcement_failed');
    const last = m.content.at(-1) as Anthropic.ToolUseBlock;
    expect(last.type).toBe('tool_use');
    expect(last.input).not.toEqual({ name: 'sample text', tags: ['sample text'] });
  });
});

describe('when the scenario does not apply, the replay says so', () => {
  for (const [name, scenario, body, message] of [
    ['model 5.5', 'schema_fail', { ...json, model: 'claude-opus-5-5' }, /never returns/],
    ['no schema in the request', 'schema_fail', base, /needs a request with/],
    ['cut without a JSON format', 'schema_fail;at=cut', tools, /needs output_config.format/],
    ['after_tool without a strict tool', 'schema_fail;at=after_tool', json, /strict: true/],
  ] as const)
    it(name, async () => {
      await expect(client(scenario).messages.create(body as Anthropic.MessageCreateParamsNonStreaming)).rejects.toThrow(message);
    });

  it('models=any overrides the model check', async () => {
    const m = await client('schema_fail;models=any').messages.create({ ...json, model: 'claude-sonnet-5-5' });
    expect(m.stop_reason).toBe('schema_enforcement_failed');
  });

  it('knows which models can return it', () => {
    for (const yes of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-6', 'global.anthropic.claude-opus-5-6']) expect(canFailSchema(yes), yes).toBe(true);
    for (const no of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5', 'claude-opus-4-5-20251101', 'claude-opus-5-20260301', 'claude-3-5-sonnet-20241022', 'claude-mythos-preview'])
      expect(canFailSchema(no), no).toBe(false);
  });
});

describe('requests Claude 5.6 turns down (S9)', () => {
  const five6 = (extra: object) => client().messages.create({ ...tools, ...extra } as Anthropic.MessageCreateParamsNonStreaming);
  for (const [name, extra] of [
    ['forced tool', { tool_choice: { type: 'tool', name: 'refund' } }],
    ['tool_choice any', { tool_choice: { type: 'any' } }],
    ['thinking disabled', { thinking: { type: 'disabled' } }],
    ['thinking budget', { thinking: { type: 'enabled', budget_tokens: 1024 } }],
    ['temperature 0', { temperature: 0 }],
    ['top_p 1', { top_p: 1 }],
    ['top_k', { top_k: 5 }],
    ['prefill', { messages: [...base.messages, { role: 'assistant', content: '{' }] }],
  ] as const)
    it(`400: ${name}`, async () => {
      await expect(five6(extra)).rejects.toBeInstanceOf(Anthropic.BadRequestError);
      const old = { ...tools, ...extra, model: 'claude-opus-4-5-20251101' } as Anthropic.MessageCreateParamsNonStreaming;
      expect((await client().messages.create(old)).stop_reason).toBe('end_turn'); // not checked for older models
    });

  it('tool_choice auto and adaptive thinking pass', async () => {
    expect((await five6({ tool_choice: { type: 'auto' }, thinking: { type: 'adaptive' } })).stop_reason).toBe('end_turn');
  });

  it('temperature 1 passes on API version 2023-06-01 and fails on 2026-10-21', async () => {
    const send = (version: string) =>
      fetch(`${baseURL}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': version },
        body: JSON.stringify({ ...base, temperature: 1 }),
      }).then((r) => r.status);
    expect(await send('2023-06-01')).toBe(200);
    expect(await send('2026-10-21')).toBe(400);
  });
});

describe('sample and cutJson', () => {
  it('follows $ref, unions, enums, const and nullable types', () => {
    const schema = {
      type: 'object',
      properties: {
        kind: { enum: ['a', 'b'] },
        v: { const: 7 },
        who: { $ref: '#/$defs/person' },
        maybe: { anyOf: [{ type: 'null' }, { type: 'integer' }] },
        note: { type: ['null', 'string'] },
      },
      $defs: { person: { type: 'object', properties: { ok: { type: 'boolean' } } } },
    };
    expect(sample(schema)).toEqual({ kind: 'a', v: 7, who: { ok: true }, maybe: 1, note: 'sample text' });
  });
  it('stops on a schema that refers to itself (the docs’ own test schema)', () => {
    expect(() => sample({ type: 'object', properties: { next: { $ref: '#' } }, required: ['next'] })).not.toThrow();
  });
  it('never produces parseable JSON', () => {
    for (const v of [{}, [], { a: 1 }, [1, 2, 3], 'x', 1, 12345, true, null, { items: [{ id: 1 }] }]) expect(() => JSON.parse(cutJson(v)), JSON.stringify(v)).toThrow();
  });
});
