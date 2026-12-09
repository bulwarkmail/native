import { describe, it, expect } from 'vitest';
import { assertSetResult, JMAPMethodError } from '../jmap-result';

describe('assertSetResult', () => {
  it('carries the refused properties on the error', () => {
    let caught: unknown;
    try {
      assertSetResult({ notUpdated: { i1: { type: 'invalidProperties', properties: ['htmlSignature'] } } });
    } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(JMAPMethodError);
    expect((caught as JMAPMethodError).type).toBe('invalidProperties');
    expect((caught as JMAPMethodError).properties).toEqual(['htmlSignature']);
  });
});
