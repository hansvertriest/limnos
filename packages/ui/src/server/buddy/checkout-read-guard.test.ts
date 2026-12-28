import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readGuard } from './buddy-agent.js';
import { checkReadInside } from './checkout-read-guard.js';

let dir: string;
let root: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-guard-'));
  root = join(dir, 'code');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'a.ts'), 'export {}');
  await writeFile(join(dir, 'secret.txt'), 'secret');
  await symlink(join(dir, 'secret.txt'), join(root, 'src', 'link.txt'));
  await symlink(dir, join(root, 'up'));
  // A run folder: its snapshot, an input copy and a node's outputs may be read; its workspace and events not.
  await mkdir(join(dir, 'run', 'pipeline', 'context'), { recursive: true });
  await writeFile(join(dir, 'run', 'pipeline', 'pipeline.yaml'), 'name: p');
  await writeFile(join(dir, 'run', 'pipeline', 'context', 'rules.md'), 'rules');
  await mkdir(join(dir, 'run', 'inputs'), { recursive: true });
  await writeFile(join(dir, 'run', 'inputs', 'scope.md'), 'scope');
  await writeFile(join(dir, 'run', 'inputs', 'other.md'), 'other');
  await mkdir(join(dir, 'run', 'steps', 'plan', 'output'), { recursive: true });
  await writeFile(join(dir, 'run', 'steps', 'plan', 'output', 'plan.md'), 'plan');
  await writeFile(join(dir, 'run', 'steps', 'plan', 'transcript.jsonl'), '{}');
  await writeFile(join(dir, 'run', 'events.jsonl'), '{}');
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('checkReadInside', () => {
  it('allows files and folders of the checkout, relative or absolute, and missing ones inside it', async () => {
    expect(await checkReadInside(root, 'Read', { file_path: 'src/a.ts' })).toEqual({ allow: true });
    expect(await checkReadInside(root, 'Read', { file_path: join(root, 'src', 'a.ts') })).toEqual({ allow: true });
    expect(await checkReadInside(root, 'Read', { file_path: join(root, 'src', 'nope.ts') })).toEqual({ allow: true });
    expect(await checkReadInside(root, 'Grep', { pattern: 'x' })).toEqual({ allow: true });
    expect(await checkReadInside(root, 'Grep', { pattern: 'x', path: 'src', glob: '*.ts' })).toEqual({ allow: true });
    expect(await checkReadInside(root, 'Glob', { pattern: 'src/**/*.ts' })).toEqual({ allow: true });
  });

  it('refuses paths outside the checkout, through .. or a symlink', async () => {
    for (const [tool, input] of [
      ['Read', { file_path: join(dir, 'secret.txt') }],
      ['Read', { file_path: '../secret.txt' }],
      ['Read', { file_path: 'src/link.txt' }],
      ['Read', { file_path: 'up/secret.txt' }],
      ['Read', { file_path: '/etc/passwd' }],
      ['Grep', { pattern: 'x', path: '/' }],
      ['Grep', { pattern: 'x', path: 'up' }],
      ['Grep', { pattern: 'x', glob: '../**' }],
      ['Glob', { pattern: '/Users/**/*' }],
      ['Glob', { pattern: '../**/*' }],
      ['Glob', { pattern: '~/.aws/*' }],
    ] as const) {
      expect((await checkReadInside(root, tool, input)).allow, `${tool} ${JSON.stringify(input)}`).toBe(false);
    }
  });

  it('allows the run\'s pipeline snapshot, its input copies and the nodes\' output folders when given as extra roots', async () => {
    const extra = [join(dir, 'run', 'pipeline'), join(dir, 'run', 'inputs', 'scope.md'), join(dir, 'run', 'steps', 'plan', 'output')];
    for (const [tool, input] of [
      ['Read', { file_path: join(dir, 'run', 'pipeline', 'pipeline.yaml') }],
      ['Read', { file_path: join(dir, 'run', 'pipeline', 'context', 'rules.md') }],
      ['Read', { file_path: join(dir, 'run', 'inputs', 'scope.md') }],
      ['Read', { file_path: join(dir, 'run', 'steps', 'plan', 'output', 'plan.md') }],
      ['Grep', { pattern: 'x', path: join(dir, 'run', 'pipeline') }],
      ['Glob', { pattern: '**/*.md', path: join(dir, 'run', 'pipeline') }],
      ['Read', { file_path: 'src/a.ts' }],
    ] as const) {
      expect((await checkReadInside(root, tool, input, extra)).allow, `${tool} ${JSON.stringify(input)}`).toBe(true);
    }
    for (const [tool, input] of [
      ['Read', { file_path: join(dir, 'run', 'inputs', 'other.md') }],
      ['Read', { file_path: join(dir, 'run', 'steps', 'plan', 'transcript.jsonl') }],
      ['Read', { file_path: join(dir, 'run', 'events.jsonl') }],
      ['Read', { file_path: join(dir, 'run', 'pipeline', '..', 'events.jsonl') }],
      ['Grep', { pattern: 'x', path: join(dir, 'run') }],
      ['Read', { file_path: join(dir, 'secret.txt') }],
      ['Read', { file_path: 'src/link.txt' }],
    ] as const) {
      expect((await checkReadInside(root, tool, input, extra)).allow, `${tool} ${JSON.stringify(input)}`).toBe(false);
    }
  });

  it('refuses every tool that is not a code tool', async () => {
    expect(await checkReadInside(root, 'Bash', { command: 'ls' })).toMatchObject({ allow: false });
    expect(await checkReadInside(root, 'Write', { file_path: 'src/a.ts' })).toMatchObject({ allow: false });
  });
});

describe('readGuard', () => {
  it('answers the hook with allow or deny', async () => {
    const hook = readGuard(root);
    const base = { session_id: 's', transcript_path: '', cwd: root, hook_event_name: 'PreToolUse' as const, tool_use_id: 't' };
    const signal = new AbortController().signal;
    expect(await hook({ ...base, tool_name: 'Read', tool_input: { file_path: 'src/a.ts' } }, 't', { signal }))
      .toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
    expect(await hook({ ...base, tool_name: 'Read', tool_input: { file_path: '../secret.txt' } }, 't', { signal }))
      .toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    const withRun = readGuard(root, [join(dir, 'run', 'pipeline')]);
    expect(await withRun({ ...base, tool_name: 'Read', tool_input: { file_path: join(dir, 'run', 'pipeline', 'pipeline.yaml') } }, 't', { signal }))
      .toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
  });
});
