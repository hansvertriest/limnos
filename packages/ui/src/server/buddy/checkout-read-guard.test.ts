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
  });
});
