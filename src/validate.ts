import { ENTRY_KEYS, PERMITTED, SSF_BETA_V1, SSF_BETA_V2 } from './spec.ts';

export type FallbackMode = { mode: 'none' } | { mode: 'default' } | { mode: 'list'; models: string[] };

export type Validated =
  | { ok: true; model: string; stream: boolean; fallbacks: FallbackMode; inputChars: number }
  | { ok: false; message: string };

const fail = (message: string): Validated => ({ ok: false, message });

/** Request checks from README "Wire spec" R4. Only the shape this replay needs; it is not a full API validator. */
export function validateRequest(body: unknown, betas: string[]): Validated {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('request body must be a JSON object');
  const b = body as Record<string, unknown>;
  if (typeof b.model !== 'string' || !b.model) return fail('model: field required');
  if (typeof b.max_tokens !== 'number' || !Number.isInteger(b.max_tokens) || b.max_tokens < 1)
    return fail('max_tokens: must be a positive integer');
  if (!Array.isArray(b.messages) || b.messages.length === 0) return fail('messages: at least one message is required');
  const model = b.model;
  const stream = b.stream === true;
  const inputChars = JSON.stringify(b.messages).length + (typeof b.system === 'string' ? b.system.length : JSON.stringify(b.system ?? '').length);

  if (b.fallbacks === undefined || b.fallbacks === null) {
    return { ok: true, model, stream, fallbacks: { mode: 'none' }, inputChars };
  }

  const ssf = betas.filter((x) => x.startsWith('server-side-fallback-'));
  const unknownSsf = ssf.find((x) => x !== SSF_BETA_V1 && x !== SSF_BETA_V2);
  if (unknownSsf) return fail(`fallbacks: not accepted with beta "${unknownSsf}"`);
  if (ssf.length === 0)
    return fail(`fallbacks: requires the "${SSF_BETA_V2}" beta (replay assumption: the docs do not state this error)`);
  if (b.fallback_credit_token !== undefined && b.fallback_credit_token !== null)
    return fail('fallback_credit_token: cannot be combined with fallbacks in the same request');

  if (b.fallbacks === 'default') {
    if (!ssf.includes(SSF_BETA_V2)) return fail(`fallbacks: "default" requires the "${SSF_BETA_V2}" beta`);
    return { ok: true, model, stream, fallbacks: { mode: 'default' }, inputChars };
  }
  if (!Array.isArray(b.fallbacks)) return fail('fallbacks: must be "default" or a list of entries');
  if (b.fallbacks.length < 1 || b.fallbacks.length > 3) return fail('fallbacks: must have 1 to 3 entries');

  const permitted = PERMITTED[model] ?? [];
  const seen = new Set<string>();
  const models: string[] = [];
  for (const [i, entry] of b.fallbacks.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return fail(`fallbacks.${i}: must be an object`);
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(key)) return fail(`fallbacks.${i}.${key}: extra inputs are not permitted`);
    }
    const m = (entry as Record<string, unknown>).model;
    if (typeof m !== 'string' || !m) return fail(`fallbacks.${i}.model: field required`);
    if (m === model) return fail(`fallbacks.${i}.model: must differ from the requested model`);
    if (seen.has(m)) return fail(`fallbacks.${i}.model: duplicate entry "${m}"`);
    if (!permitted.includes(m)) return fail(`fallbacks.${i}.model: "${m}" is not a permitted fallback model for ${model}`);
    seen.add(m);
    models.push(m);
  }
  return { ok: true, model, stream, fallbacks: { mode: 'list', models }, inputChars };
}

export function parseBetas(header: string | undefined | null): string[] {
  return (header ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}
