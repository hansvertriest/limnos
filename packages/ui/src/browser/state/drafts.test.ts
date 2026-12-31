import { describe, expect, it } from 'vitest';
import { commentKey, Drafts, fixKey, fixPatch, fixText } from './drafts';
import { reviewFix } from './review-fixtures.test-support';

describe('review-drafts', () => {
  it('keeps a draft until it is dropped', () => {
    const drafts = new Drafts<string>();
    drafts.set('a', 'typed');
    expect(drafts.get('a')).toBe('typed');
    drafts.drop('a');
    expect(drafts.get('a')).toBeUndefined();
  });

  it('keeps what was typed while the text before it was being saved', () => {
    const drafts = new Drafts<string>();
    drafts.set('a', 'typed');
    drafts.set('a', 'typed on');
    drafts.drop('a', 'typed');
    expect(drafts.get('a')).toBe('typed on');
    drafts.drop('a', 'typed on');
    expect(drafts.get('a')).toBeUndefined();
  });

  it('tells the runs, steps, outputs, lines and comments apart', () => {
    const keys = [
      commentKey('r1', 'plan', 'plan', 3), commentKey('r2', 'plan', 'plan', 3), commentKey('r1', 'spec', 'plan', 3),
      commentKey('r1', 'plan', 'summary', 3), commentKey('r1', 'plan', 'plan', 4), commentKey('r1', 'plan', 'plan', 3, 'c1'), commentKey('r1', 'plan', 'plan', 3, 'c2'),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(commentKey('r1', 'plan', 'plan', 3, 'c1')).toBe(commentKey('r1', 'plan', 'plan', 9, 'c1'));
  });

  it('tells the same fix id of two subjects apart', () => {
    expect(fixKey('r1', 'app:1', 'f1')).not.toBe(fixKey('r1', 'app:2', 'f1'));
  });

  it('sends a fix as it was typed: trimmed places, emptied ones cleared', () => {
    const fix = reviewFix('f1', { file: 'src/a.ts', symbol: 'A.b', line: 3 });
    const text = fixText(fix);
    expect(fixPatch(text, false)).toEqual({ problem: fix.problem, fix: fix.fix, priority: fix.priority, file: 'src/a.ts', symbol: 'A.b', line: 3 });
    expect(fixPatch({ ...text, file: ' src/b.ts ', symbol: ' ', line: 'x' }, false)).toMatchObject({ file: 'src/b.ts', symbol: null, line: null });
  });

  it('sends a pipeline fix with its change and no place in the code', () => {
    const text = fixText(reviewFix('f1', { pipeline: { step: 'slice', target: 'pipeline.yaml', diff: '-a\n+b\n' } }));
    expect(fixPatch({ ...text, step: ' plan ' }, true)).toEqual({ problem: text.problem, fix: text.fix, priority: text.priority, pipeline: { step: 'plan', target: 'pipeline.yaml', diff: '-a\n+b\n' } });
  });
});
