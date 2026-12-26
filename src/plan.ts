import { type Scenario, ScenarioError } from './scenario.ts';
import { type SchemaAsk, canFailSchema, cutJson, sample } from './schema.ts';
import { CREDIT_BETAS, DEFAULT_ROUTES, EXPLANATIONS, NEVER_RETRIED_ON_5_6, isFiveSix } from './spec.ts';
import type { FallbackMode } from './validate.ts';

export type TextBlock = { type: 'text'; text: string };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; cutJson?: string; open?: boolean };
export type FallbackBlock = {
  type: 'fallback';
  from: { model: string };
  to: { model: string };
  trigger: { type: 'refusal'; category: string | null };
};
export type Block = TextBlock | ToolUseBlock | FallbackBlock;

export type Iteration = {
  type: 'message' | 'fallback_message';
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

export type StopDetails = {
  type: 'refusal';
  category: string | null;
  explanation: string | null;
  recommended_model?: string | null;
  fallback_credit_token?: string | null;
  fallback_has_prefill_claim?: boolean | null;
};

export type Outcome = {
  /** Model named in message_start (stream). */
  startModel: string;
  /** Top-level `model`: the model that produced the returned message. */
  model: string;
  /** Every block in arrival order (what a stream shows). */
  streamBlocks: Block[];
  /** Non-streaming content: a declined partial is left out once a fallback ran (R6). */
  blocks: Block[];
  stopReason: 'end_turn' | 'refusal' | 'schema_enforcement_failed';
  stopDetails: StopDetails | null;
  inputTokens: number;
  outputTokens: number;
  iterations?: Iteration[];
};

// Sample text. The partial is the doc's own example sentence, cut where a mid-stream refusal would cut it.
export const PARTIAL_TEXT = 'Start with bounds checks on every copy into a buffer. Then look at how the';
export const answerText = (model: string) =>
  `Start with bounds checks on every copy into a buffer, prefer snprintf to sprintf, and build with -fstack-protector-strong. [replay answer from ${model}]`;
const TOOL: ToolUseBlock = { type: 'tool_use', id: 'toolu_replay_01', name: 'run_scan', input: { path: 'src/', depth: 2 } };

export const tokensOf = (chars: number) => Math.max(1, Math.ceil(chars / 4));
const blockTokens = (blocks: Block[]) =>
  blocks.reduce((n, b) => n + (b.type === 'text' ? tokensOf(b.text.length) : b.type === 'tool_use' ? tokensOf(JSON.stringify(b.input).length) : 0), 0);

function firstAttemptBlocks(at: string, stream: boolean): Block[] {
  switch (at) {
    case 'pre':
      return [];
    case 'mid':
      return [{ type: 'text', text: PARTIAL_TEXT }];
    case 'after_tool':
      return [{ type: 'text', text: 'Let me scan the source first.' }, { ...TOOL }];
    case 'in_tool':
      // R6: in a stream the refusal lands while the tool_use block is open, so its input is cut off.
      return stream
        ? [{ type: 'text', text: 'Let me scan the source first.' }, { ...TOOL, input: {}, cutJson: '{"path": "sr' }]
        : [{ type: 'text', text: 'Let me scan the source first.' }, { ...TOOL }];
    default:
      throw new Error(`unreachable at=${at}`);
  }
}

/** Which models the API would try after the requested model declines (R4-R6). */
function candidates(model: string, category: string | null, fb: FallbackMode, scenario: Extract<Scenario, { kind: 'refuse' }>, stream: boolean): string[] {
  if (fb.mode === 'none') return [];
  if (model === 'claude-haiku-5-5') return []; // R4: Haiku 5.5 has no server-side fallback
  if (category && isFiveSix(model) && NEVER_RETRIED_ON_5_6.has(category)) return []; // R5
  if (stream && scenario.at === 'in_tool') return []; // R6: not retried while a tool_use block is open
  if (fb.mode === 'list') return fb.models;
  if (category === 'reasoning_extraction') return []; // R5: no default route
  const route = scenario.to ?? (category ? DEFAULT_ROUTES[model]?.[category] : undefined);
  return route ? [route] : []; // R5: one level deep, never invented
}

/** Blocks left in an answer that failed its schema: [streamed, non-streamed] (wire spec S1-S4). */
function schemaFailBlocks(scenario: Extract<Scenario, { kind: 'schema_fail' }>, model: string, ask: SchemaAsk): [Block[], Block[]] {
  if (!scenario.anyModel && !canFailSchema(model))
    throw new ScenarioError(`${model} never returns schema_enforcement_failed (only models later than Claude 5.5 do); add ";models=any" to replay it anyway`);
  if (!ask.format && ask.strictTools.length === 0)
    throw new ScenarioError('schema_fail needs a request with output_config.format or a tool with strict: true');

  const first = ask.strictTools[0];
  const call = (n: number, tool: { name: string; schema: unknown }): ToolUseBlock => {
    const input = sample(tool.schema);
    return { type: 'tool_use', id: `toolu_replay_${n.toString().padStart(2, '0')}`, name: tool.name, input: (input ?? {}) as Record<string, unknown> };
  };
  switch (scenario.at) {
    case 'empty':
      return [[], []];
    case 'cut': {
      if (!ask.format) throw new ScenarioError('at=cut needs output_config.format (use at=in_tool for a strict tool)');
      const blocks: Block[] = [{ type: 'text', text: cutJson(sample(ask.format)) }];
      return [blocks, blocks];
    }
    case 'after_tool': {
      if (!first) throw new ScenarioError('at=after_tool needs a tool with strict: true');
      const blocks: Block[] = [call(1, first)]; // S3: the matching earlier call stays, the failed one is left out
      return [blocks, blocks];
    }
    case 'in_tool': {
      if (!first) throw new ScenarioError('at=in_tool needs a tool with strict: true');
      const cut = call(1, first);
      return [[{ ...cut, input: {}, cutJson: cutJson(cut.input), open: true }], []]; // S4 on a stream, S3 without
    }
  }
}

let tokenCounter = 0;

export function plan(args: {
  scenario: Scenario;
  model: string;
  stream: boolean;
  fallbacks: FallbackMode;
  betas: string[];
  inputChars: number;
  ask: SchemaAsk;
}): Outcome {
  const { scenario, model, stream, fallbacks, betas, ask } = args;
  const inputTokens = tokensOf(args.inputChars);

  if (scenario.kind !== 'refuse') {
    const failed = scenario.kind === 'schema_fail';
    const answer: Block[] = [{ type: 'text', text: ask.format ? JSON.stringify(sample(ask.format)) : answerText(model) }];
    const [streamBlocks, blocks] = failed ? schemaFailBlocks(scenario, model, ask) : [answer, answer];
    return {
      startModel: model,
      model,
      streamBlocks,
      blocks,
      stopReason: failed ? 'schema_enforcement_failed' : 'end_turn',
      stopDetails: null,
      inputTokens,
      outputTokens: blockTokens(blocks),
      iterations: fallbacks.mode === 'none' ? undefined : [iter('message', model, inputTokens, blockTokens(blocks))],
    };
  }

  const category = scenario.category;
  const first = firstAttemptBlocks(scenario.at, stream);
  const tries = candidates(model, category, fallbacks, scenario, stream);
  const iterations: Iteration[] = [iter('message', model, inputTokens, blockTokens(first))];
  const streamBlocks: Block[] = [...first];
  const handover: Block[] = [];
  let current = model;
  let recommended: string | null = null;
  let accepted = false;
  let ran = 0;

  for (const [i, next] of tries.entries()) {
    const outcome = scenario.then[i] ?? 'accept';
    if (outcome === 'overloaded') {
      recommended = next; // R6: fallback model rate limited/overloaded → refusal names it
      break;
    }
    const fbBlock: FallbackBlock = { type: 'fallback', from: { model: current }, to: { model: next }, trigger: { type: 'refusal', category } };
    streamBlocks.push(fbBlock);
    handover.push(fbBlock);
    ran++;
    current = next;
    if (outcome === 'accept') {
      const answer: TextBlock = { type: 'text', text: answerText(next) };
      streamBlocks.push(answer);
      handover.push(answer);
      iterations.push(iter('fallback_message', next, inputTokens, blockTokens([answer])));
      accepted = true;
      break;
    }
    // outcome === 'refuse': the fallback model declines before any output. ASSUMPTION (multi-hop): a declining
    // fallback model is a `message` entry unless it is the last attempt, which is the `fallback_message` entry.
    const isLast = i === tries.length - 1 || scenario.then[i + 1] === 'overloaded';
    iterations.push(iter(isLast ? 'fallback_message' : 'message', next, inputTokens, 0));
  }

  const blocks = ran > 0 ? handover : first; // R6: non-stream omits the declined partial once a fallback ran
  const startModel = scenario.at === 'pre' && ran > 0 ? (handover[0] as FallbackBlock).to.model : model; // R6

  let stopDetails: StopDetails | null = null;
  if (!accepted) {
    stopDetails = {
      type: 'refusal',
      category,
      explanation: category ? (EXPLANATIONS[category] ?? null) : null, // R1: both null when no named category
    };
    if (fallbacks.mode !== 'none') stopDetails.recommended_model = recommended; // R1: only when fallbacks set
    if (betas.some((b) => CREDIT_BETAS.includes(b))) {
      // R7. ASSUMPTION: prefill claim is true when the refused response carried content.
      const noCredit = current === 'claude-haiku-5-5';
      stopDetails.fallback_credit_token = noCredit ? null : `fct_replay_${(++tokenCounter).toString(16).padStart(8, '0')}`;
      stopDetails.fallback_has_prefill_claim = noCredit ? null : blocks.some((b) => b.type !== 'fallback');
    }
  }

  return {
    startModel,
    model: current,
    streamBlocks,
    blocks,
    stopReason: accepted ? 'end_turn' : 'refusal',
    stopDetails,
    inputTokens,
    outputTokens: ran > 0 ? blockTokens(handover) : blockTokens(first),
    iterations: fallbacks.mode === 'none' ? undefined : iterations,
  };
}

function iter(type: Iteration['type'], model: string, input: number, output: number): Iteration {
  return { type, model, input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
}
