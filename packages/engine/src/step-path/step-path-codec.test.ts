import { describe, expect, it } from 'vitest';
import { stepPathCodec as codec } from './step-path-codec.js';

const slices = [{ id: 'data-model' }, { id: 'auth-api' }, { id: 'ui' }];

describe('step-path codec', () => {
  it('parses the user form', () => {
    expect(codec.parse('build')).toEqual({ ok: true, value: { step: 'build' } });
    expect(codec.parse('build:03')).toEqual({ ok: true, value: { step: 'build', slice: { index: 3 } } });
    expect(codec.parse('build:auth-api')).toEqual({ ok: true, value: { step: 'build', slice: { id: 'auth-api' } } });
    expect(codec.parse('build:2/implement')).toEqual({ ok: true, value: { step: 'build', slice: { index: 2 }, subStep: 'implement' } });
  });

  it('rejects malformed user forms', () => {
    for (const text of ['', 'Build', 'build:', 'build:0', 'build/implement', 'a:b:c']) {
      const result = codec.parse(text);
      expect(result.ok ? 'ok' : result.errors[0]?.code, text).toBe('invalid-step-path');
    }
  });

  it('formats slice keys with at least two digits', () => {
    expect(codec.sliceKey({ index: 2, total: 5, id: 'auth-api' })).toBe('02-auth-api');
    expect(codec.sliceKey({ index: 7, total: 120, id: 'x' })).toBe('007-x');
  });

  it('resolves a slice by index or id', () => {
    const byIndex = codec.parse('build:02');
    const byId = codec.parse('build:auth-api');
    const expected = { ok: true, value: { step: 'build', slice: { index: 2, total: 3, id: 'auth-api' } } };
    expect(byIndex.ok && codec.resolve(byIndex.value, slices)).toEqual(expected);
    expect(byId.ok && codec.resolve(byId.value, slices)).toEqual(expected);
  });

  it('reports a slice that is not in the list', () => {
    const missing = codec.resolve({ step: 'build', slice: { index: 9 } }, slices);
    expect(missing.ok ? 'ok' : missing.errors[0]?.code).toBe('unknown-slice');
    expect(codec.resolve({ step: 'build', slice: { id: 'nope' } }, slices).ok).toBe(false);
  });

  it('formats and parses the storage form', () => {
    const node = { step: 'build', slice: { index: 2, total: 3, id: 'auth-api' }, subStep: 'implement' };
    expect(codec.format(node, 'storage')).toBe('build/02-auth-api/implement');
    expect(codec.format(node, 'user')).toBe('build:02/implement');
    expect(codec.format({ step: 'build', slice: { id: 'auth-api' } }, 'user')).toBe('build:auth-api');
    expect(codec.parseStorage('build/02-auth-api/implement')).toEqual({ ok: true, value: { ...node, slice: { ...node.slice, total: 0 } } });
    expect(codec.parseStorage('scope')).toEqual({ ok: true, value: { step: 'scope' } });
    expect(codec.parseStorage('build:02').ok).toBe(false);
  });

  it('keeps the padding width of a long list when a storage path is parsed and formatted again', () => {
    for (const path of ['build/100-last/implement', 'build/007-x', 'build/0042-y/check', 'build/02-auth-api']) {
      const parsed = codec.parseStorage(path);
      expect(parsed.ok && codec.format(parsed.value, 'storage')).toBe(path);
    }
    const parsed = codec.parseStorage('build/007-x');
    expect(parsed.ok && parsed.value.slice && codec.sliceKey(parsed.value.slice)).toBe('007-x');
  });
});
