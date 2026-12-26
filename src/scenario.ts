import { CATEGORIES, type Category } from './spec.ts';

/** Where the first (requested) model declines. */
export type RefuseAt = 'pre' | 'mid' | 'after_tool' | 'in_tool';
/** What each fallback attempt does, in order. */
export type FallbackOutcome = 'accept' | 'refuse' | 'overloaded';

/** What is left of an answer that failed its schema (wire spec S1-S4). */
export type SchemaFailAt = 'empty' | 'cut' | 'after_tool' | 'in_tool';

export type Scenario =
  | { kind: 'ok' }
  | {
      kind: 'schema_fail';
      at: SchemaFailAt;
      /** Also answer for models that the docs say never return this stop reason (5.5 and earlier). */
      anyModel: boolean;
    }
  | {
      kind: 'refuse';
      at: RefuseAt;
      category: Category;
      /** One outcome per fallback attempt; missing entries default to 'accept'. */
      then: FallbackOutcome[];
      /** Route to use under fallbacks:"default" when the docs publish none for this model+category. */
      to?: string;
    };

export class ScenarioError extends Error {}

const AT = new Set<RefuseAt>(['pre', 'mid', 'after_tool', 'in_tool']);
const SCHEMA_AT = new Set<SchemaFailAt>(['empty', 'cut', 'after_tool', 'in_tool']);
const OUTCOMES = new Set<FallbackOutcome>(['accept', 'refuse', 'overloaded']);

function pairsOf(pairs: string[]): [string, string][] {
  return pairs.map((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 1) throw new ScenarioError(`expected key=value, got "${pair}"`);
    return [pair.slice(0, eq), pair.slice(eq + 1)];
  });
}

function parseSchemaFail(pairs: string[]): Scenario {
  const s: Extract<Scenario, { kind: 'schema_fail' }> = { kind: 'schema_fail', at: 'empty', anyModel: false };
  for (const [key, value] of pairsOf(pairs)) {
    if (key === 'at' && SCHEMA_AT.has(value as SchemaFailAt)) s.at = value as SchemaFailAt;
    else if (key === 'at') throw new ScenarioError(`at must be one of ${[...SCHEMA_AT].join(', ')}`);
    else if (key === 'models' && value === 'any') s.anyModel = true;
    else throw new ScenarioError(`unknown option "${key}=${value}"`);
  }
  return s;
}

/**
 * Parse `ok`, `schema_fail;at=cut` or `refuse;at=mid;category=cyber;then=refuse,accept;to=claude-opus-5-5`.
 * category=null gives a refusal with no named category. Unknown categories are allowed on purpose
 * (the docs say more values can be added), so clients can be tested against one they have never seen.
 */
export function parseScenario(raw: string | undefined | null): Scenario {
  const text = (raw ?? '').trim() || 'ok';
  const [kind, ...pairs] = text.split(';').map((s) => s.trim()).filter(Boolean);
  if (kind === 'ok') {
    if (pairs.length) throw new ScenarioError(`"ok" takes no options, got "${pairs.join(';')}"`);
    return { kind: 'ok' };
  }
  if (kind === 'schema_fail') return parseSchemaFail(pairs);
  if (kind !== 'refuse') throw new ScenarioError(`unknown scenario "${kind}" (use "ok", "refuse;..." or "schema_fail;...")`);

  const s: Extract<Scenario, { kind: 'refuse' }> = { kind: 'refuse', at: 'pre', category: 'cyber', then: [] };
  for (const [key, value] of pairsOf(pairs)) {
    switch (key) {
      case 'at':
        if (!AT.has(value as RefuseAt)) throw new ScenarioError(`at must be one of ${[...AT].join(', ')}`);
        s.at = value as RefuseAt;
        break;
      case 'category':
        if (value === 'null') s.category = null;
        else if (/^[a-z][a-z0-9_]{0,40}$/.test(value)) s.category = value as Category;
        else throw new ScenarioError(`bad category "${value}" (known: ${CATEGORIES.join(', ')}, or null)`);
        break;
      case 'then': {
        const list = value.split(',').map((v) => v.trim());
        for (const v of list) if (!OUTCOMES.has(v as FallbackOutcome)) throw new ScenarioError(`then: unknown outcome "${v}"`);
        s.then = list as FallbackOutcome[];
        break;
      }
      case 'to':
        if (!/^claude-[a-z0-9-]+$/.test(value)) throw new ScenarioError(`bad model id "${value}"`);
        s.to = value;
        break;
      default:
        throw new ScenarioError(`unknown option "${key}"`);
    }
  }
  return s;
}
