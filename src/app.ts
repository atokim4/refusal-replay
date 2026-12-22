import { Hono } from 'hono';
import { plan } from './plan.ts';
import { renderMessage, renderStream, sseText } from './render.ts';
import { ScenarioError, parseScenario } from './scenario.ts';
import { parseBetas, validateRequest } from './validate.ts';

export type AppOptions = {
  /** Scenario used when a request names none and the queue is empty. */
  defaultScenario?: string;
  /** Pause between stream events, for watching a UI react. */
  delayMs?: number;
  /** How many request bodies /_replay/requests keeps. */
  keep?: number;
};

type Logged = { at: string; scenario: string; betas: string[]; body: unknown };

const apiError = (type: string, message: string) => ({ type: 'error', error: { type, message } });

export function createApp(opts: AppOptions = {}) {
  const app = new Hono();
  const queue: string[] = [];
  const log: Logged[] = [];
  const keep = opts.keep ?? 50;
  let seq = 0;

  app.get('/health', (c) => c.json({ ok: true, queued: queue.length }));

  // Queue scenarios for the next requests, in order (for multi-turn tests).
  app.post('/_replay/queue', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { scenarios?: unknown } | null;
    const list = body?.scenarios;
    if (!Array.isArray(list) || !list.every((s) => typeof s === 'string'))
      return c.json(apiError('invalid_request_error', 'expected {"scenarios": ["refuse;at=mid", ...]}'), 400);
    try {
      list.forEach((s) => parseScenario(s));
    } catch (e) {
      return c.json(apiError('invalid_request_error', `scenario: ${(e as Error).message}`), 400);
    }
    queue.push(...list);
    return c.json({ queued: queue.length });
  });
  app.delete('/_replay/queue', (c) => {
    queue.length = 0;
    log.length = 0;
    return c.json({ queued: 0 });
  });
  app.get('/_replay/requests', (c) => c.json({ requests: log }));

  app.post('/v1/messages', async (c) => {
    const id = `msg_replay_${(++seq).toString().padStart(6, '0')}`;
    c.header('request-id', `req_replay_${seq}`);
    const body = await c.req.json().catch(() => undefined);
    if (body === undefined) return c.json(apiError('invalid_request_error', 'request body is not valid JSON'), 400);

    const betas = parseBetas(c.req.header('anthropic-beta'));
    const v = validateRequest(body, betas);
    if (!v.ok) return c.json(apiError('invalid_request_error', v.message), 400);

    const raw = c.req.header('x-replay-scenario') ?? queue.shift() ?? opts.defaultScenario ?? 'ok';
    let scenario;
    try {
      scenario = parseScenario(raw);
    } catch (e) {
      if (e instanceof ScenarioError) return c.json(apiError('invalid_request_error', `x-replay-scenario: ${e.message}`), 400);
      throw e;
    }
    log.push({ at: new Date().toISOString(), scenario: raw, betas, body });
    if (log.length > keep) log.shift();

    const outcome = plan({ scenario, model: v.model, stream: v.stream, fallbacks: v.fallbacks, betas, inputChars: v.inputChars });
    if (!v.stream) return c.json(renderMessage(outcome, id));

    const events = renderStream(outcome, id);
    const delay = opts.delayMs ?? 0;
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const e of events) {
          controller.enqueue(enc.encode(sseText(e)));
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        }
        controller.close();
      },
    });
    return c.body(stream, 200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  });

  app.notFound((c) => c.json(apiError('not_found_error', `${c.req.method} ${c.req.path} is not served by refusal-replay`), 404));
  return app;
}
