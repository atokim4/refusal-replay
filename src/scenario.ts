import { CATEGORIES, type Category } from './spec.ts';

/** Where the first (requested) model declines. */
export type RefuseAt = 'pre' | 'mid' | 'after_tool' | 'in_tool';
/** What each fallback attempt does, in order. */
export type FallbackOutcome = 'accept' | 'refuse' | 'overloaded';

export type Scenario =
  | { kind: 'ok' }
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
const OUTCOMES = new Set<FallbackOutcome>(['accept', 'refuse', 'overloaded']);

/**
 * Parse `ok` or `refuse;at=mid;category=cyber;then=refuse,accept;to=claude-opus-5-5`.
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
  if (kind !== 'refuse') throw new ScenarioError(`unknown scenario "${kind}" (use "ok" or "refuse;...")`);

  const s: Extract<Scenario, { kind: 'refuse' }> = { kind: 'refuse', at: 'pre', category: 'cyber', then: [] };
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq < 1) throw new ScenarioError(`expected key=value, got "${pair}"`);
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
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
