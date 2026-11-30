import { describe, expect, it } from 'vitest';
import { isIntegerType, isUnsignedType } from '../../src/ddf/schema.js';

describe('integer field types', () => {
  it('treats only uint and fixed as unsigned', () => {
    for (const t of ['uint32', 'uint64', 'fixed32', 'fixed64']) expect(isUnsignedType(t), t).toBe(true);
    for (const t of ['int32', 'int64', 'sint32', 'sint64', 'sfixed32', 'sfixed64']) {
      expect(isIntegerType(t), t).toBe(true);
      expect(isUnsignedType(t), t).toBe(false);
    }
    expect(isUnsignedType('float')).toBe(false);
  });
});
