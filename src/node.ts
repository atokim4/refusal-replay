#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { parseScenario } from './scenario.ts';

const port = Number(process.env.PORT ?? 4010);
const host = process.env.HOST ?? '127.0.0.1';
const defaultScenario = process.env.REPLAY_SCENARIO ?? 'ok';
const delayMs = Number(process.env.REPLAY_DELAY_MS ?? 0);

parseScenario(defaultScenario); // fail fast on a typo
if (!Number.isFinite(port) || !Number.isFinite(delayMs)) throw new Error('PORT and REPLAY_DELAY_MS must be numbers');

serve({ fetch: createApp({ defaultScenario, delayMs }).fetch, port, hostname: host }, (info) => {
  console.log(`refusal-replay on http://${host}:${info.port}  default scenario: ${defaultScenario}`);
  console.log(`point your client at it: ANTHROPIC_BASE_URL=http://${host}:${info.port} ANTHROPIC_API_KEY=replay`);
});
