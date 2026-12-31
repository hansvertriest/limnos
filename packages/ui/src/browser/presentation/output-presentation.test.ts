import { describe, expect, it } from 'vitest';
import type { StepProvenance } from '../../contract/ui-api-contract';
import { commentableLines, formatSize, inlineSpans, outputPlan, outputState, provenanceSections, STICKY_CONTENTS_FROM, tableGroups, takesComments, tooLargeText } from './output-presentation';

describe('outputPlan: markdown', () => {
  it('maps every row to its source line, joining a paragraph and skipping fences and blank lines', () => {
    const text = '# Scope\n\nFirst line\nsecond line\n\n- one\n  - nested\n1. numbered\n\n```ts\nconst a = 1;\n```\n> quoted\n---\n';
    const plan = outputPlan('md', text);
    expect(plan.kind).toBe('markdown');
    if (plan.kind !== 'markdown') {
      return;
    }
    expect(plan.rows.map(row => [row.kind, row.line, row.endLine])).toEqual([
      ['h1', 1, 1], ['p', 3, 4], ['li', 6, 6], ['li', 7, 7], ['li', 8, 8], ['code', 11, 11], ['quote', 13, 13], ['rule', 14, 14],
    ]);
    expect(plan.rows[1]?.text).toBe('First line second line');
    expect(plan.rows[3]).toMatchObject({ depth: 1, ordered: false });
    expect(plan.rows[4]).toMatchObject({ ordered: true });
    expect(commentableLines(plan)).toEqual([1, 3, 6, 7, 8, 11, 13, 14]);
  });

  it('renders a table row by row: a header, a row per line with as many cells, no row for the divider', () => {
    const plan = outputPlan('md', 'Intro\n| File | Change |\n|---|:-:|\n| `a|b.ts` | add \\| fix |\n| c.ts |\n\nafter');
    expect(plan.kind).toBe('markdown');
    if (plan.kind !== 'markdown') {
      return;
    }
    expect(plan.rows.map(row => [row.kind, row.line])).toEqual([['p', 1], ['tr', 2], ['tr', 4], ['tr', 5], ['p', 7]]);
    expect(plan.rows[1]).toMatchObject({ cells: ['File', 'Change'], header: true, columns: 2 });
    expect(plan.rows[2]).toMatchObject({ cells: ['`a|b.ts`', 'add | fix'], columns: 2 });
    expect(plan.rows[2]?.header).toBeUndefined();
    expect(plan.rows[3]?.cells).toEqual(['c.ts', '']);
    expect(commentableLines(plan)).toEqual([1, 2, 4, 5, 7]);
  });

  it('groups the rows of a table too wide for a phone, and leaves a narrow one among the rest', () => {
    const wide = '| a | b | c | d |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |';
    const plan = outputPlan('md', `# Head\n${wide}\n\n${wide}\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\nafter`);
    const groups = plan.kind === 'markdown' ? tableGroups(plan.rows) : [];
    expect(groups.map(group => [group.columns, group.rows.map(row => row.kind).join(' ')])).toEqual([
      [undefined, 'h1'], [4, 'tr tr'], [4, 'tr tr'], [undefined, 'tr tr p'],
    ]);
  });

  it('keeps pipe lines without a divider on lines of their own', () => {
    const plan = outputPlan('md', '| a |\n| b |');
    expect(plan.kind === 'markdown' && plan.rows.map(row => [row.kind, row.text])).toEqual([['p', '| a |'], ['p', '| b |']]);
  });

  it('ends a paragraph where a heading or list starts', () => {
    const plan = outputPlan('summary', 'Done.\n## Next\n- a');
    expect(plan.kind === 'markdown' && plan.rows.map(row => row.kind)).toEqual(['p', 'h2', 'li']);
  });

  it('builds the contents from headings, sticky only for a long file with several', () => {
    const short = outputPlan('md', '# A\n## B\ntext');
    expect(short.kind === 'markdown' && short.contents).toEqual([{ level: 1, text: 'A', line: 1 }, { level: 2, text: 'B', line: 2 }]);
    expect(short.kind === 'markdown' && short.stickyContents).toBe(false);
    const long = outputPlan('md', ['# A', '## `B` part', ...Array.from({ length: STICKY_CONTENTS_FROM }, (_, i) => `line ${i}`)].join('\n'));
    expect(long.kind === 'markdown' && long.stickyContents).toBe(true);
    expect(long.kind === 'markdown' && long.contents[1]?.text).toBe('B part');
  });
});

describe('inlineSpans', () => {
  it('splits code, bold and italics and keeps the rest as text', () => {
    expect(inlineSpans('a `x` **b** *c* d')).toEqual([
      { kind: 'text', text: 'a ' }, { kind: 'code', text: 'x' }, { kind: 'text', text: ' ' }, { kind: 'b', text: 'b' },
      { kind: 'text', text: ' ' }, { kind: 'i', text: 'c' }, { kind: 'text', text: ' d' },
    ]);
    expect(inlineSpans('<b>no html</b>')).toEqual([{ kind: 'text', text: '<b>no html</b>' }]);
  });

  it('reads underscores as emphasis only with no letter or digit on either side', () => {
    expect(inlineSpans('open my_file_name.ts and snake_case_2')).toEqual([{ kind: 'text', text: 'open my_file_name.ts and snake_case_2' }]);
    expect(inlineSpans('an _aside_, and __loud__.')).toEqual([
      { kind: 'text', text: 'an ' }, { kind: 'i', text: 'aside' }, { kind: 'text', text: ', and ' }, { kind: 'b', text: 'loud' }, { kind: 'text', text: '.' },
    ]);
    expect(inlineSpans('x_y_ and _y_z')).toEqual([{ kind: 'text', text: 'x_y_ and _y_z' }]);
  });

  it('reads code inside bold and italics, and emphasis inside each other', () => {
    expect(inlineSpans('**The two `FactoryNameResolver` renames:** done')).toEqual([
      { kind: 'b', text: 'The two FactoryNameResolver renames:', children: [
        { kind: 'text', text: 'The two ' }, { kind: 'code', text: 'FactoryNameResolver' }, { kind: 'text', text: ' renames:' },
      ] },
      { kind: 'text', text: ' done' },
    ]);
    expect(inlineSpans('**`export-granularity`**')).toEqual([
      { kind: 'b', text: 'export-granularity', children: [{ kind: 'code', text: 'export-granularity' }] },
    ]);
    expect(inlineSpans('*see `a*b` and __`x_y`__*')).toEqual([
      { kind: 'i', text: 'see a*b and x_y', children: [
        { kind: 'text', text: 'see ' }, { kind: 'code', text: 'a*b' }, { kind: 'text', text: ' and ' },
        { kind: 'b', text: 'x_y', children: [{ kind: 'code', text: 'x_y' }] },
      ] },
    ]);
    expect(inlineSpans('**bold *it* end** and *it **bold** end*')).toEqual([
      { kind: 'b', text: 'bold it end', children: [{ kind: 'text', text: 'bold ' }, { kind: 'i', text: 'it' }, { kind: 'text', text: ' end' }] },
      { kind: 'text', text: ' and ' },
      { kind: 'i', text: 'it bold end', children: [{ kind: 'text', text: 'it ' }, { kind: 'b', text: 'bold' }, { kind: 'text', text: ' end' }] },
    ]);
  });

  it('keeps backticks inside code as code, not emphasis', () => {
    expect(inlineSpans('`**not bold**` and 2 * 3 * 4')).toEqual([
      { kind: 'code', text: '**not bold**' }, { kind: 'text', text: ' and 2 * 3 * 4' },
    ]);
  });
});

describe('outputPlan: slices, json and text', () => {
  it('turns a slice list into cards and keeps its JSON tree', () => {
    const plan = outputPlan('slices', JSON.stringify({ slices: [{ id: 'auth-api', title: 'Auth API', description: 'd', repos: ['backend'], acceptance: ['works'], dependsOn: [] }, { id: 'ui' }] }));
    expect(plan.kind).toBe('slices');
    if (plan.kind !== 'slices') {
      return;
    }
    expect(plan.cards[0]).toEqual({ id: 'auth-api', title: 'Auth API', description: 'd', repos: ['backend'], acceptance: ['works'], dependsOn: [] });
    expect(plan.cards[1]).toMatchObject({ id: 'ui', title: 'ui', repos: [] });
    expect(plan.tree.kind).toBe('object');
  });

  it('falls back to text when an output does not parse as its type', () => {
    const slices = outputPlan('slices', '{"items": []}');
    expect(slices.kind === 'text' && slices.note).toContain('slice list');
    const json = outputPlan('json', '{oops');
    expect(json).toMatchObject({ kind: 'text', lines: ['{oops'] });
    expect(json.kind === 'text' && json.note).toContain('JSON');
  });

  it('opens a JSON tree two levels deep and counts each fold', () => {
    const plan = outputPlan('json', JSON.stringify({ a: { b: { c: 1 } }, list: [true, null, 'x'] }));
    expect(plan.kind).toBe('json');
    if (plan.kind !== 'json' || plan.tree.kind === 'leaf') {
      return;
    }
    expect(plan.tree).toMatchObject({ open: true, count: '2 keys' });
    const a = plan.tree.children[0];
    expect(a).toMatchObject({ key: 'a', open: true, count: '1 key' });
    const b = a?.kind === 'object' ? a.children[0] : undefined;
    expect(b).toMatchObject({ key: 'b', open: false });
    const list = plan.tree.children[1];
    expect(list?.kind === 'array' && list.children.map(c => c.kind === 'leaf' && [c.key, c.value, c.type])).toEqual([['0', 'true', 'boolean'], ['1', 'null', 'null'], ['2', '"x"', 'string']]);
  });

  it('shows untyped text as lines, without a final empty one, and takes no comments', () => {
    const plan = outputPlan('text', 'a\nb\n');
    expect(plan).toEqual({ kind: 'text', lines: ['a', 'b'] });
    expect(commentableLines(plan)).toEqual([]);
    expect(takesComments('md')).toBe(true);
    expect(takesComments('slices')).toBe(false);
  });
});

describe('outputState', () => {
  const node = { label: 'scope', status: 'succeeded' as const, outputs: [{ name: 'scope.md', exists: true }] };

  it('is ready for an output that exists', () => {
    expect(outputState(node, node.outputs[0])).toEqual({ kind: 'ready' });
  });

  it('says why an output cannot be shown', () => {
    expect(outputState({ ...node, status: 'pending' }, undefined)).toMatchObject({ kind: 'didnt-run', title: "Step didn't run" });
    expect(outputState({ ...node, status: 'skipped' }, undefined).kind).toBe('didnt-run');
    expect(outputState({ ...node, outputs: [] }, undefined)).toMatchObject({ kind: 'no-outputs', title: 'Step has no outputs' });
    const missing = outputState({ ...node, status: 'failed' }, { name: 'scope.md', exists: false });
    expect(missing.kind).toBe('missing');
    expect(missing.kind !== 'ready' && missing.text).toContain('failed before writing');
  });
});

describe('provenanceSections', () => {
  const provenance: StepProvenance = {
    runId: 'r', path: 'scope', label: 'scope', kind: 'agent', status: 'reused',
    prompt: 'Scope {{inputs.scope}}', promptAsWritten: true,
    instructions: { path: 'context/scope.md', text: '# How' },
    context: [{ label: 'input scope', path: '/runs/r/scope.md' }],
    model: 'opus', tools: ['Read', 'Grep'], permissionMode: 'acceptEdits', maxTurns: 40,
    costUsd: 0.412, turns: 23, durationMs: 125_000, reusedFrom: 'p',
    outputs: [{ name: 'scope.md', type: 'md', readers: [{ path: 'slice', label: 'slice', how: 'context', prs: [] }, { path: 'build/02-b/implement', label: 'build:02/implement', how: 'template', prs: ['backend'] }] }],
    transcript: 'scope',
  };

  it('lists the sections in order, the prompt marked as written', () => {
    const sections = provenanceSections(provenance);
    expect(sections.map(s => s.kind)).toEqual(['prompt', 'instructions', 'context', 'facts', 'facts', 'readers', 'transcript']);
    expect(sections[0]).toMatchObject({ note: 'as written in the pipeline', text: 'Scope {{inputs.scope}}' });
    expect(sections[3]).toMatchObject({ title: 'Settings', rows: [{ label: 'Model', value: 'opus' }, { label: 'Tools', value: 'Read, Grep' }, { label: 'Permission mode', value: 'acceptEdits' }, { label: 'Max turns', value: '40' }] });
    expect(sections[4]).toMatchObject({ title: 'Cost', rows: [{ label: 'Cost', value: '$0.41' }, { label: 'Turns', value: '23' }, { label: 'Duration', value: '2m 05s' }] });
    expect(sections[4]?.kind === 'facts' && sections[4].note).toContain('run p');
    expect(sections[5]).toMatchObject({ outputs: [{ name: 'scope.md', readers: [{ how: 'reads it as context' }, { how: 'fills a template with it', prs: ['backend'] }] }] });
  });

  it('shows a command step its command and no empty context bundle', () => {
    const sections = provenanceSections({ runId: 'r', path: 'verify', label: 'verify', kind: 'command', status: 'succeeded', command: 'npm test', context: [], outputs: [], transcript: 'verify' });
    expect(sections.map(s => s.kind)).toEqual(['command', 'readers', 'transcript']);
  });
});

describe('formatSize', () => {
  it('words a size', () => {
    expect([formatSize(812), formatSize(4300), formatSize(1_400_000), formatSize(1024 * 1024)]).toEqual(['812 B', '4.2 KB', '1.4 MB', '1 MB']);
  });

  it('rounds up, so just over 1 MiB reads 1.1 MB', () => {
    expect(formatSize(1024 * 1024 + 24)).toBe('1.1 MB');
  });

  it('words 4.2 MB as 4.2 MB', () => {
    expect(formatSize(4.2 * 1024 * 1024)).toBe('4.2 MB');
  });

  it('words a size under 1 MB in KB', () => {
    expect([formatSize(512 * 1024), formatSize(1000), formatSize(1025)]).toEqual(['512.0 KB', '1000 B', '1.1 KB']);
  });
});

describe('too large to show', () => {
  it('says the size and the limit', () => {
    expect(tooLargeText({ bytes: 4.2 * 1024 * 1024, limit: 1024 * 1024 })).toBe('Too large to show: 4.2 MB (limit 1 MB)');
  });

  it('never words a size just over the limit as the limit', () => {
    expect(tooLargeText({ bytes: 1_048_600, limit: 1024 * 1024 })).toBe('Too large to show: 1.1 MB (limit 1 MB)');
  });

  it('words a size under 1 MB against a smaller limit', () => {
    expect(tooLargeText({ bytes: 700 * 1024, limit: 512 * 1024 })).toBe('Too large to show: 700.0 KB (limit 512.0 KB)');
  });

  it('makes an over-limit output too large, not ready', () => {
    const node = { label: 'scope', status: 'succeeded' as const, outputs: [{}] };
    expect(outputState(node, { name: 'big.md', exists: true, tooLarge: { bytes: 2 * 1024 * 1024, limit: 1024 * 1024 } }))
      .toEqual({ kind: 'too-large', title: 'Too large to show', text: '2 MB (limit 1 MB)' });
  });
});

describe('provenanceSections: files too large to show', () => {
  it('carries tooLarge on the instructions and the index of a context file', () => {
    const tooLarge = { bytes: 2 * 1024 * 1024, limit: 1024 * 1024 };
    const sections = provenanceSections({
      runId: 'r', path: 'plan', label: 'plan', kind: 'agent', status: 'succeeded', outputs: [], transcript: 'plan',
      instructions: { path: 'context/plan.md', tooLarge },
      context: [{ label: 'step scope', path: 'context/scope.md', tooLarge, index: 0 }],
    });
    expect(sections.find(s => s.kind === 'instructions')).toMatchObject({ path: 'context/plan.md', tooLarge });
    expect(sections.find(s => s.kind === 'context')).toMatchObject({ files: [{ tooLarge, index: 0 }] });
  });
});
