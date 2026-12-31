import { describe, expect, it } from 'vitest';
import type { Pipeline } from '../pipeline/pipeline.js';
import { formatRunId, isRunId, parseRunId, scopingDocName, scopingSlug, slugify } from './run-id.js';

const at = new Date(2026, 11, 30, 14, 12);

function declared(...specs: { name: string; type: 'file' | 'text'; required?: boolean }[]): Pipeline['inputs'] {
  return Object.fromEntries(specs.map(spec => [spec.name, { required: false, ...spec }]));
}

describe('slugify', () => {
  it('turns a doc name into a slug', () => {
    expect(slugify('/docs/Scope (v2) FINAL.md')).toBe('scope-v2-final');
    expect(slugify('Café Über.md')).toBe('cafe-uber');
  });

  it('leaves nothing for a name without latin characters', () => {
    expect(slugify('日本語.md')).toBeUndefined();
    expect(slugify('---.md')).toBeUndefined();
  });

  it('cuts a long name at a dash within 32 characters, and one long word hard at 32', () => {
    const slug = slugify('the quick brown fox jumps over the lazy dog.md');
    expect(slug).toBe('the-quick-brown-fox-jumps-over');
    expect(slugify(`${'a'.repeat(40)}.md`)).toBe('a'.repeat(32));
    expect(slugify(`${'a'.repeat(32)}-tail.md`)).toBe('a'.repeat(32));
  });
});

describe('scopingSlug', () => {
  it('names the run after the first required file input', () => {
    const inputs = declared({ name: 'notes', type: 'file' }, { name: 'note', type: 'text' }, { name: 'scope', type: 'file', required: true });
    expect(scopingSlug(inputs, {
      notes: { type: 'file', source: '/p/notes.md' }, note: { type: 'text' }, scope: { type: 'file', source: '/p/Checkout v2.md' },
    })).toBe('checkout-v2');
  });

  it('takes the first file input when none is required', () => {
    const inputs = declared({ name: 'a', type: 'file' }, { name: 'b', type: 'file' });
    expect(scopingSlug(inputs, { a: { type: 'file', source: '/p/alpha.md' }, b: { type: 'file', source: '/p/beta.md' } })).toBe('alpha');
  });

  it('names a rerun after the original source, never the run copy under inputs/', () => {
    const inputs = declared({ name: 'scope', type: 'file', required: true });
    expect(scopingSlug(inputs, { scope: { type: 'file', source: '/runs/x/inputs/scope.md', origin: '/p/checkout.md' } })).toBe('checkout');
  });

  it('gives none without a file input', () => {
    expect(scopingSlug(declared({ name: 'note', type: 'text' }), { note: { type: 'text' } })).toBeUndefined();
    expect(scopingSlug(declared({ name: 'scope', type: 'file' }), {})).toBeUndefined();
  });
});

describe('scopingDocName', () => {
  const file = (source: string) => ({ type: 'file' as const, source });

  it('names the doc the id was slugged from, as the user wrote it, without its extension', () => {
    const inputs = { notes: file('/a/notes.md'), scope: file('/home/me/Checkout v2.md'), brief: { type: 'text' as const } };
    expect(scopingDocName('checkout-v2-20261231-1200-abc', inputs)).toBe('Checkout v2');
  });

  it('takes the first file input for an id without a slug', () => {
    expect(scopingDocName('20261231-1200-abc', { brief: { type: 'text' }, scope: file('/a/scope.v1.md') })).toBe('scope.v1');
  });

  it('reads an upload by the name it was uploaded as', () => {
    expect(scopingDocName('plan-20261231-1200-abc', { scope: file('upload:Plan.md') })).toBe('Plan');
  });

  it('is absent without a file input', () => {
    expect(scopingDocName('20261231-1200-abc', { brief: { type: 'text' } })).toBeUndefined();
    expect(scopingDocName('20261231-1200-abc', {})).toBeUndefined();
  });
});

describe('run ids', () => {
  it('formats both formats', () => {
    expect(formatRunId('checkout-v2', at, 'a3f')).toBe('checkout-v2-20261230-1412-a3f');
    expect(formatRunId(undefined, at, 'a3f')).toBe('20261230-1412-a3f');
  });

  it('parses a slug ending in digits by the last three parts', () => {
    const id = formatRunId('release-2026', at, '0b1');
    expect(parseRunId(id)).toEqual({ slug: 'release-2026', date: '20261230', time: '1412', suffix: '0b1' });
    expect(parseRunId('20261223-1412-a3f')).toEqual({ date: '20261223', time: '1412', suffix: 'a3f' });
  });

  it('accepts old ids and rejects bad ones', () => {
    expect(isRunId('20261223-1412-a3f')).toBe(true);
    expect(isRunId(`${'a'.repeat(32)}-20261223-1412-a3f`)).toBe(true);
    for (const bad of [
      'Checkout-20261223-1412-a3f', 'a/b-20261223-1412-a3f', '..-20261223-1412-a3f', '../20261223-1412-a3f',
      'a--b-20261223-1412-a3f', '-20261223-1412-a3f', `${'a'.repeat(33)}-20261223-1412-a3f`, '20261223-1412-a3g', '20261223-1412', '',
    ]) {
      expect(isRunId(bad), bad).toBe(false);
    }
  });
});
