// End-to-end: the official @anthropic-ai/sdk talks to the replay server over real HTTP.
import Anthropic, { BetaFallbackState, betaRefusalFallbackMiddleware } from '@anthropic-ai/sdk';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { PARTIAL_TEXT } from '../src/plan.ts';

let server: ReturnType<typeof serve>;
let baseURL = '';
const SSF = 'server-side-fallback-2026-07-01' as const;
const msgs = [{ role: 'user' as const, content: 'How do I prevent buffer overflows in C?' }];

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = serve({ fetch: createApp().fetch, port: 0, hostname: '127.0.0.1' }, () => resolve());
  });
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(async () => {
  await fetch(`${baseURL}/_replay/queue`, { method: 'DELETE' });
});

const client = (scenario?: string) =>
  new Anthropic({ apiKey: 'replay', baseURL, maxRetries: 0, defaultHeaders: scenario ? { 'x-replay-scenario': scenario } : {} });
const queue = (...scenarios: string[]) =>
  fetch(`${baseURL}/_replay/queue`, { method: 'POST', body: JSON.stringify({ scenarios }), headers: { 'content-type': 'application/json' } });

// The two patterns the census sorts code into.
const naiveText = (m: Anthropic.Message) => m.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
const checkedText = (m: Anthropic.Message) => (m.stop_reason === 'refusal' ? null : naiveText(m));

describe('non-streaming refusal (R1)', () => {
  it('pre-output: HTTP 200, empty content, category + explanation', async () => {
    const m = await client('refuse;at=pre').messages.create({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs });
    expect(m.stop_reason).toBe('refusal');
    expect(m.content).toEqual([]);
    expect(m.stop_details?.category).toBe('cyber');
    expect(m.stop_details?.explanation).toMatch(/cyber harm/);
    expect(() => (m.content[0] as Anthropic.TextBlock).text).toThrow(TypeError); // content[0].text crashes
  });

  it('partway: the naive reader returns cut-off text as if it were the answer', async () => {
    const m = await client('refuse;at=mid').messages.create({ model: 'claude-sonnet-5-6', max_tokens: 256, messages: msgs });
    expect(m.stop_reason).toBe('refusal');
    expect(naiveText(m)).toBe(PARTIAL_TEXT); // the bug the census counts
    expect(checkedText(m)).toBeNull(); // the fix
  });

  it('null category is a final value, both fields null', async () => {
    const m = await client('refuse;category=null').messages.create({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs });
    expect(m.stop_details).toMatchObject({ type: 'refusal', category: null, explanation: null });
  });

  it('a complete tool_use can precede the refusal: stop_reason is refusal, not tool_use', async () => {
    const m = await client('refuse;at=after_tool').messages.create({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs });
    expect(m.stop_reason).toBe('refusal');
    expect(m.content.some((b) => b.type === 'tool_use')).toBe(true); // a loop keyed on content would run it
  });

  it('ok scenario has stop_details null', async () => {
    const m = await client().messages.create({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs });
    expect(m.stop_reason).toBe('end_turn');
    expect(m.stop_details).toBeNull();
  });
});

describe('streaming refusal (R2)', () => {
  it('partial text streams, then message_delta carries refusal; finalMessage has it', async () => {
    const stream = client('refuse;at=mid').messages.stream({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs });
    let shown = '';
    stream.on('text', (t) => (shown += t));
    const final = await stream.finalMessage();
    expect(shown).toBe(PARTIAL_TEXT); // already on screen before the stop reason arrives
    expect(final.stop_reason).toBe('refusal');
    expect(final.stop_details?.category).toBe('cyber');
  });

  it('raw events end content_block_stop → message_delta(refusal) → message_stop, no error event', async () => {
    const res = await fetch(`${baseURL}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-replay-scenario': 'refuse;at=mid' },
      body: JSON.stringify({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, stream: true }),
    });
    const names = [...(await res.text()).matchAll(/^event: (\S+)$/gm)].map((x) => x[1]);
    expect(names.slice(-3)).toEqual(['content_block_stop', 'message_delta', 'message_stop']);
    expect(names).not.toContain('error');
  });
});

describe('server-side fallback (R4-R6)', () => {
  it('default routing: Opus 5.6 cryptanalysis → Opus 5.5, fallback block first, iterations', async () => {
    const m = await client('refuse;category=cryptanalysis').beta.messages.create({
      model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: 'default',
    });
    expect(m.model).toBe('claude-opus-5-5');
    expect(m.stop_reason).toBe('end_turn');
    expect(m.content[0]).toMatchObject({ type: 'fallback', from: { model: 'claude-opus-5-6' }, to: { model: 'claude-opus-5-5' } });
    expect(m.usage.iterations?.map((i) => i.type)).toEqual(['message', 'fallback_message']);
  });

  it('default routing has no route for Opus 5.6 cyber: refusal stands, recommended_model null', async () => {
    const m = await client('refuse;category=cyber').beta.messages.create({
      model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: 'default',
    });
    expect(m.stop_reason).toBe('refusal');
    expect(m.stop_details).toMatchObject({ recommended_model: null });
  });

  it('non-streaming mid refusal + fallback leaves the partial out', async () => {
    const m = await client('refuse;at=mid').beta.messages.create({
      model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: [{ model: 'claude-opus-5-5' }],
    });
    expect(JSON.stringify(m.content)).not.toContain(PARTIAL_TEXT);
  });

  it('streaming mid refusal + fallback: wire message_start names the REQUESTED model, SDK finalMessage corrects it', async () => {
    const stream = client('refuse;at=mid').beta.messages.stream({
      model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: [{ model: 'claude-opus-5-5' }],
    });
    const final = await stream.finalMessage();
    const fb = final.content.filter((b) => b.type === 'fallback');
    expect(final.stop_reason).toBe('end_turn');
    expect(final.model).toBe('claude-opus-5-5'); // SDK 1.24 BetaMessageStream takes it from the fallback block
    expect(fb.at(-1)?.to.model).toBe('claude-opus-5-5');
    expect(final.content[0]).toMatchObject({ type: 'text', text: PARTIAL_TEXT }); // partial kept on the stream

    // A hand-rolled SSE reader that takes the model from message_start gets the declining model (R6).
    const res = await fetch(`${baseURL}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-beta': SSF, 'x-replay-scenario': 'refuse;at=mid' },
      body: JSON.stringify({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, stream: true, fallbacks: [{ model: 'claude-opus-5-5' }] }),
    });
    const start = (await res.text()).match(/"type":"message_start","message":(\{.*?"model":"([^"]+)")/);
    expect(start?.[2]).toBe('claude-opus-5-6');
  });

  it('streaming pre-output fallback: message_start already names the fallback model', async () => {
    const final = await client('refuse;at=pre').beta.messages
      .stream({ model: 'claude-sonnet-5-6', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: 'default' })
      .finalMessage();
    expect(final.model).toBe('claude-sonnet-5');
    expect(final.content[0]?.type).toBe('fallback');
  });

  it('5.6 never retries general_harms, even with a list', async () => {
    const m = await client('refuse;category=general_harms').beta.messages.create({
      model: 'claude-sonnet-5-6', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: [{ model: 'claude-sonnet-5-5' }],
    });
    expect(m.stop_reason).toBe('refusal');
    expect(m.content.some((b) => b.type === 'fallback')).toBe(false);
  });

  it('overloaded fallback model: refusal returned with recommended_model', async () => {
    const m = await client('refuse;then=overloaded').beta.messages.create({
      model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: [{ model: 'claude-opus-5-5' }],
    });
    expect(m.stop_reason).toBe('refusal');
    expect(m.stop_details?.recommended_model).toBe('claude-opus-5-5');
  });

  it('whole chain declines: one fallback block per handover, stop_reason refusal', async () => {
    const m = await client('refuse;then=refuse,refuse').beta.messages.create({
      model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, betas: [SSF],
      fallbacks: [{ model: 'claude-opus-5-5' }, { model: 'claude-opus-5' }],
    });
    expect(m.stop_reason).toBe('refusal');
    expect(m.content.filter((b) => b.type === 'fallback')).toHaveLength(2);
  });

  it('open tool_use in a stream is not retried', async () => {
    const final = await client('refuse;at=in_tool').beta.messages
      .stream({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: [{ model: 'claude-opus-5-5' }] })
      .finalMessage();
    expect(final.stop_reason).toBe('refusal');
    expect(final.stop_details?.recommended_model).toBeNull();
  });

  it('Haiku 5.5 default: stays declined; credit token null', async () => {
    const m = await client('refuse').beta.messages.create({
      model: 'claude-haiku-5-5', max_tokens: 256, messages: msgs, betas: [SSF], fallbacks: 'default',
    });
    expect(m.stop_reason).toBe('refusal');
    expect(m.stop_details?.fallback_credit_token).toBeNull();
  });
});

describe('request validation (R4)', () => {
  const bad = async (body: Record<string, unknown>, betas: string[] = [SSF]) => {
    const err = await client('refuse')
      .beta.messages.create({ model: 'claude-opus-5-6', max_tokens: 64, messages: msgs, betas, ...body } as never)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Anthropic.BadRequestError);
    return (err as InstanceType<typeof Anthropic.BadRequestError>).message;
  };
  it('"default" with the 06-01 beta', async () => expect(await bad({ fallbacks: 'default' }, ['server-side-fallback-2026-06-01'])).toMatch(/default/));
  it('an unknown server-side-fallback beta', async () => expect(await bad({ fallbacks: 'default' }, ['server-side-fallback-2026-06-09'])).toMatch(/not accepted/));
  it('four entries', async () =>
    expect(await bad({ fallbacks: [{ model: 'claude-opus-5-5' }, { model: 'claude-opus-5' }, { model: 'claude-opus-4-8' }, { model: 'claude-sonnet-5' }] })).toMatch(/1 to 3/));
  it('a model outside the permitted list', async () => expect(await bad({ fallbacks: [{ model: 'claude-sonnet-5-5' }] })).toMatch(/permitted/));
  it('an unknown entry key', async () => expect(await bad({ fallbacks: [{ model: 'claude-opus-5-5', temperature: 0 }] })).toMatch(/extra inputs/));
  it('a Haiku 5.5 list', async () => {
    const err = await client('refuse')
      .beta.messages.create({ model: 'claude-haiku-5-5', max_tokens: 64, messages: msgs, betas: [SSF], fallbacks: [{ model: 'claude-sonnet-5' }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Anthropic.BadRequestError);
  });
});

describe('client-side middleware against the replay (credit token path)', () => {
  it('non-streaming: refused once, middleware retries on the fallback model', async () => {
    await queue('refuse;at=pre', 'ok');
    const c = new Anthropic({
      apiKey: 'replay', baseURL, maxRetries: 0,
      middleware: [betaRefusalFallbackMiddleware([{ model: 'claude-opus-5-5' }], { onError: () => {} })],
    });
    const state = new BetaFallbackState();
    const m = await c.beta.messages.create({ model: 'claude-opus-5-6', max_tokens: 256, messages: msgs }, { fallbackState: state });
    expect(m.stop_reason).toBe('end_turn');
    expect(m.content[0]).toMatchObject({ type: 'fallback', to: { model: 'claude-opus-5-5' } });
    const sent = (await (await fetch(`${baseURL}/_replay/requests`)).json()) as { requests: { body: Record<string, unknown> }[] };
    expect(sent.requests[1]?.body).toMatchObject({ model: 'claude-opus-5-5' });
    const tok = sent.requests[1]?.body.fallback_credit_token as string | { token: string };
    expect(typeof tok === 'string' ? tok : tok.token).toMatch(/^fct_replay_/); // SDK 1.24 sends the {token, mode} form
  });
});
