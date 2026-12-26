import { describe, expect, it } from 'vitest';
import { ScenarioError, parseScenario } from '../src/scenario.ts';
import { chunks } from '../src/render.ts';

describe('parseScenario', () => {
  it('defaults to ok', () => expect(parseScenario('')).toEqual({ kind: 'ok' }));
  it('refuse defaults: pre, cyber', () => expect(parseScenario('refuse')).toEqual({ kind: 'refuse', at: 'pre', category: 'cyber', then: [] }));
  it('full form', () =>
    expect(parseScenario('refuse;at=mid;category=null;then=refuse,accept;to=claude-opus-5-5')).toEqual({
      kind: 'refuse', at: 'mid', category: null, then: ['refuse', 'accept'], to: 'claude-opus-5-5',
    }));
  it('schema_fail defaults: empty, only models that can return it', () =>
    expect(parseScenario('schema_fail')).toEqual({ kind: 'schema_fail', at: 'empty', anyModel: false }));
  for (const bad of ['nope', 'ok;at=mid', 'refuse;at=late', 'refuse;then=maybe', 'refuse;category=Bad!', 'refuse;x=1', 'refuse;at', 'refuse;to=gpt-4', 'schema_fail;at=mid', 'schema_fail;models=some', 'schema_fail;x=1'])
    it(`rejects "${bad}"`, () => expect(() => parseScenario(bad)).toThrow(ScenarioError));
});

describe('chunks', () => {
  it('rejoins to the input', () => {
    const t = 'Start with bounds checks on every copy into a buffer. Then look at how the';
    expect(chunks(t).join('')).toBe(t);
    expect(chunks(t).length).toBeGreaterThan(1);
  });
  it('handles a word longer than the chunk size', () => expect(chunks('x'.repeat(50), 8).join('')).toBe('x'.repeat(50)));
});
