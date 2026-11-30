import { describe, expect, it } from 'vitest';
import { printDocument } from '../../src/ddf/codec.js';
import { isIntegerType, isUnsignedType } from '../../src/ddf/schema.js';

describe('field order', () => {
  it('writes fields in field-number order, as the editor does', () => {
    // A vector font as the Defold 1.14.1 editor saves it: vector_font_mode (20) and runtime (21) after styles (19).
    const font = { runtime: true, vector_font_mode: 'VECTOR_FONT_MODE_VECTOR', styles: [{ name: 'default' }], characters: 'A', material: '/m.material', font: '/f.ttf' };
    expect(printDocument(font, 'dmRenderDDF.FontDesc', { docLevel: 0 })).toBe(
      'font: "/f.ttf"\nmaterial: "/m.material"\ncharacters: "A"\nstyles {\n  name: "default"\n}\nvector_font_mode: VECTOR_FONT_MODE_VECTOR\nruntime: true\n',
    );
    // Defold's save_data_project places these by hand: font_size before style, wrap_w after wrap_v.
    expect(printDocument({ font_size: 24, style: 'notice' }, 'dmGameSystemDDF.LabelDesc', { docLevel: 0 })).toBe('style: "notice"\nfont_size: 24.0\n');
    const sampler = { name: 's', wrap_w: 'WRAP_MODE_REPEAT', wrap_v: 'WRAP_MODE_REPEAT', max_anisotropy: 1 };
    expect(printDocument(sampler, 'dmRenderDDF.MaterialDesc.Sampler', { docLevel: 0 })).toBe(
      'name: "s"\nwrap_v: WRAP_MODE_REPEAT\nmax_anisotropy: 1.0\nwrap_w: WRAP_MODE_REPEAT\n',
    );
  });
});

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
