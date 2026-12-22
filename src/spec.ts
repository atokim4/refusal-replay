// Facts from the platform docs. Each constant names its source in the README "Wire spec" section.

export const CATEGORIES = [
  'cyber',
  'cryptanalysis',
  'bio',
  'frontier_llm',
  'reasoning_extraction',
  'general_harms',
] as const; // R3
export type Category = (typeof CATEGORIES)[number] | null;

export const EXPLANATIONS: Record<string, string> = {
  // R1: the doc's own sample text for cyber; others are replay-authored, display-only (R1: don't parse explanation).
  cyber: 'This request was declined because it could enable cyber harm.',
  cryptanalysis: 'This request was declined because it could help break widely used cryptography.',
  bio: 'This request was declined because it could enable biological harm.',
  frontier_llm: 'This request was declined because it could speed up frontier AI development.',
  reasoning_extraction: 'This request was declined because it asks for the model’s internal reasoning.',
  general_harms: 'This request was declined under the usage policy.',
};

export const SSF_BETA_V2 = 'server-side-fallback-2026-07-01'; // R4
export const SSF_BETA_V1 = 'server-side-fallback-2026-06-01'; // R4
export const CREDIT_BETAS = ['fallback-credit-2026-07-01', 'fallback-credit-2026-06-01', SSF_BETA_V2, SSF_BETA_V1]; // R7

// R4: permitted fallback models (reference__fallback-models.md:31-41).
export const PERMITTED: Record<string, string[]> = {
  'claude-fable-5-2': ['claude-fable-5-1', 'claude-opus-5', 'claude-opus-4-8'],
  'claude-fable-5-1': ['claude-opus-5', 'claude-opus-4-8'],
  'claude-fable-5': ['claude-opus-5', 'claude-opus-4-8'],
  'claude-opus-5-6': ['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8'],
  'claude-opus-5-5': ['claude-opus-5', 'claude-opus-4-8'],
  'claude-opus-5': ['claude-opus-4-8'],
  'claude-sonnet-5-6': ['claude-sonnet-5-5', 'claude-sonnet-5'],
  'claude-sonnet-5-5': ['claude-sonnet-5'],
  'claude-haiku-5-5': [],
};

// R5: only the default routes the docs publish. Anything else = no route unless the scenario names one.
export const DEFAULT_ROUTES: Record<string, Partial<Record<string, string>>> = {
  'claude-opus-5-6': { cryptanalysis: 'claude-opus-5-5' },
  'claude-sonnet-5-6': {
    cyber: 'claude-sonnet-5',
    frontier_llm: 'claude-sonnet-5',
    bio: 'claude-sonnet-5-5',
    cryptanalysis: 'claude-sonnet-5-5',
  },
  'claude-sonnet-5-5': { cyber: 'claude-sonnet-5', frontier_llm: 'claude-sonnet-5' },
  'claude-opus-5': { cyber: 'claude-opus-4-8' },
};

// R5: 5.6 models never retry these server-side, even with a list.
export const NEVER_RETRIED_ON_5_6 = new Set(['general_harms', 'reasoning_extraction']);
export const isFiveSix = (model: string) => model === 'claude-opus-5-6' || model === 'claude-sonnet-5-6';

export const ENTRY_KEYS = new Set(['model', 'max_tokens', 'thinking', 'output_config', 'speed']); // R4
