import type { Block, Outcome } from './plan.ts';
import { tokensOf } from './plan.ts';

export type SseEvent = { event: string; data: Record<string, unknown> };

const usage = (o: Outcome) => ({
  input_tokens: o.inputTokens,
  output_tokens: o.outputTokens,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  ...(o.iterations ? { iterations: o.iterations } : {}),
});

const wireBlock = (b: Block): Record<string, unknown> => {
  if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input };
  return { ...b };
};

/** Non-streaming body (R1, R6). */
export function renderMessage(o: Outcome, id: string): Record<string, unknown> {
  return {
    id,
    type: 'message',
    role: 'assistant',
    model: o.model,
    content: o.blocks.map(wireBlock),
    stop_reason: o.stopReason,
    stop_sequence: null,
    stop_details: o.stopDetails,
    usage: usage(o),
  };
}

/** Split text into a few word-boundary chunks so clients see real deltas. */
export function chunks(text: string, size = 24): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf(' ', size);
    if (cut <= 0) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/** Event list for a stream (R2, R6). */
export function renderStream(o: Outcome, id: string): SseEvent[] {
  const ev: SseEvent[] = [];
  ev.push({
    event: 'message_start',
    data: {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: o.startModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        stop_details: null,
        usage: { input_tokens: o.inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    },
  });

  o.streamBlocks.forEach((b, index) => {
    if (b.type === 'text') {
      ev.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } });
      for (const piece of chunks(b.text)) {
        ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } } });
      }
    } else if (b.type === 'tool_use') {
      ev.push({
        event: 'content_block_start',
        data: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } },
      });
      const json = b.cutJson ?? JSON.stringify(b.input);
      for (const piece of chunks(json, 8)) {
        ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: piece } } });
      }
    } else {
      // R6: a fallback block is a start + stop pair with no deltas.
      ev.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { ...b } } });
    }
    // S4: a strict call that fails partway stays open, so the client never gets its content_block_stop.
    if (!(b.type === 'tool_use' && b.open)) ev.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
  });

  const streamedOut = o.streamBlocks.reduce((n, b) => n + (b.type === 'text' ? tokensOf(b.text.length) : 0), 0);
  ev.push({
    event: 'message_delta',
    data: {
      type: 'message_delta',
      delta: { stop_reason: o.stopReason, stop_sequence: null, stop_details: o.stopDetails },
      usage: { output_tokens: Math.max(streamedOut, 1), ...(o.iterations ? { iterations: o.iterations } : {}) },
    },
  });
  ev.push({ event: 'message_stop', data: { type: 'message_stop' } });
  return ev;
}

export const sseText = (e: SseEvent) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
