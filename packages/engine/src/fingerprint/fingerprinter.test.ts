import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentInvocation } from '../execution/step-invocation.js';
import type { InputValue } from '../run/run.js';
import type { AgentStep, CommandStep } from '../schema/pipeline-schema.js';
import { TemplateEngine } from '../template/template-engine.js';
import { Fingerprinter } from './fingerprinter.js';
import type { FingerprintRequest } from './fingerprinter.js';

let root: string;
const fingerprinter = new Fingerprinter(new TemplateEngine());

const step: AgentStep = {
  kind: 'agent', id: 'scope', prompt: 'Scope {{inputs.title}}', instructions: 'context/scope.md',
  context: [{ source: 'input', input: 'scope' }, { source: 'file', file: 'context/style.md' }],
  outputs: [], git: { commit: 'none' }, onFailure: 'stop',
} as unknown as AgentStep;

/** A run folder with instructions, a context file and a file input, as the runner would see it. */
async function runFolder(name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(join(dir, 'pipeline/context'), { recursive: true });
  await mkdir(join(dir, 'inputs'), { recursive: true });
  await writeFile(join(dir, 'pipeline/context/scope.md'), 'You scope.');
  await writeFile(join(dir, 'pipeline/context/style.md'), 'Style.');
  await writeFile(join(dir, 'inputs/scope.md'), '# Scope');
  return dir;
}

function request(runDir: string, extra: { step?: AgentStep | CommandStep; inputs?: Record<string, InputValue>; invocation?: Partial<AgentInvocation> } = {}): FingerprintRequest {
  const invocation: AgentInvocation = {
    kind: 'agent', prompt: 'Scope Billing', permissionMode: 'acceptEdits', model: 'claude-haiku-4-5',
    instructionsPath: join(runDir, 'pipeline/context/scope.md'),
    cwd: join(runDir, 'workspace'), env: { A: '1' }, outputDir: join(runDir, 'steps/scope/out'), outputs: ['scope.md'], repoDirs: {},
    context: [
      { label: 'input scope', path: join(runDir, 'inputs/scope.md'), origin: 'declared' },
      { label: 'file context/style.md', path: join(runDir, 'pipeline/context/style.md'), origin: 'declared' },
    ],
    ...extra.invocation,
  };
  const inputs: Record<string, InputValue> = extra.inputs ?? {
    scope: { type: 'file', source: '/somewhere/scope.md', path: join(runDir, 'inputs/scope.md') },
    title: { type: 'text', value: 'Billing' },
    unused: { type: 'text', value: 'not read' },
  };
  return { step: extra.step ?? step, invocation, inputs, runId: basename(runDir), runDir };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'limnos-fp-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('Fingerprinter', () => {
  it('is stable for the same inputs, across run folders and key order', async () => {
    const a = await fingerprinter.fingerprint(request(await runFolder('run-a')));
    const b = await fingerprinter.fingerprint(request(await runFolder('run-b')));
    const reordered = Object.fromEntries(Object.entries(step).reverse()) as unknown as AgentStep;
    const c = await fingerprinter.fingerprint(request(join(root, 'run-a'), { step: reordered }));
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(fingerprinter.diff(a, b)).toEqual([]);
  });

  it('changes when a context file\'s content changes, and says so', async () => {
    const dir = await runFolder('run');
    const before = await fingerprinter.fingerprint(request(dir));
    await writeFile(join(dir, 'pipeline/context/style.md'), 'Style, edited.');
    const after = await fingerprinter.fingerprint(request(dir));
    expect(after.hash).not.toBe(before.hash);
    expect(fingerprinter.diff(before, after)).toEqual(['context']);
  });

  it('tracks instructions, settings, the definition and the inputs it reads as separate components', async () => {
    const dir = await runFolder('run');
    const base = await fingerprinter.fingerprint(request(dir));

    await writeFile(join(dir, 'pipeline/context/scope.md'), 'You scope, carefully.');
    expect(fingerprinter.diff(base, await fingerprinter.fingerprint(request(dir)))).toEqual(['instructions']);
    await writeFile(join(dir, 'pipeline/context/scope.md'), 'You scope.');

    expect(fingerprinter.diff(base, await fingerprinter.fingerprint(request(dir, { invocation: { model: 'claude-sonnet-5' } })))).toEqual(['settings']);
    expect(fingerprinter.diff(base, await fingerprinter.fingerprint(request(dir, { step: { ...step, prompt: 'Scope it' } })))).toEqual(['definition', 'inputs']);

    const inputs = request(dir).inputs;
    const changedUnused = await fingerprinter.fingerprint(request(dir, { inputs: { ...inputs, unused: { type: 'text', value: 'other' } } }));
    expect(changedUnused.hash).toBe(base.hash);
    const changedTitle = await fingerprinter.fingerprint(request(dir, { inputs: { ...inputs, title: { type: 'text', value: 'Orders' } } }));
    expect(fingerprinter.diff(base, changedTitle)).toEqual(['inputs']);
  });

  it('fingerprints a command step from its definition, settings and the inputs its command reads', async () => {
    const dir = await runFolder('run');
    const command = { kind: 'command', id: 'lint', run: 'lint {{inputs.title}}', cwd: 'workspace', outputs: [], git: { commit: 'auto' }, onFailure: 'stop' } as CommandStep;
    const fp = (title: string) => fingerprinter.fingerprint({
      step: command, runId: 'run', runDir: dir, inputs: { title: { type: 'text', value: title } },
      invocation: { kind: 'command', command: `lint ${title}`, cwd: join(dir, 'workspace'), env: {}, outputDir: join(dir, 'out'), repoDirs: {}, context: [] },
    });
    expect(fingerprinter.diff(await fp('a'), await fp('a'))).toEqual([]);
    expect(fingerprinter.diff(await fp('a'), await fp('b'))).toEqual(['inputs']);
  });

  it('does not count the run\'s own id inside run files, so a slice file naming its branch compares equal across runs', async () => {
    const fp = async (name: string) => {
      const dir = await runFolder(name);
      await writeFile(join(dir, 'pipeline/context/style.md'), `branch limnos/${name}/01-model`);
      return fingerprinter.fingerprint(request(dir));
    };
    expect(fingerprinter.diff(await fp('run-a'), await fp('run-b'))).toEqual([]);
  });

  it('marks a missing file instead of failing, and diffs everything against nothing', async () => {
    const dir = await runFolder('run');
    const fp = await fingerprinter.fingerprint(request(dir, { invocation: { instructionsPath: join(dir, 'nope.md') } }));
    expect(fp.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprinter.diff(undefined, fp)).toEqual(['definition', 'settings', 'instructions', 'context', 'repoContext', 'inputs', 'extraContext', 'basis']);
  });

  it('counts the extra context as its own component, empty for a node that got none', async () => {
    const dir = await runFolder('20261223-1412-a3f');
    await mkdir(join(dir, 'extra-context/r1'), { recursive: true });
    await writeFile(join(dir, 'extra-context/r1/note.md'), 'use JWT');
    const plain = request(dir);
    const extra = { label: 'Additional context from the user for rerun r1', path: join(dir, 'extra-context/r1/note.md'), origin: 'extra-context' as const };
    const none = await fingerprinter.fingerprint(plain);
    const some = await fingerprinter.fingerprint(request(dir, { invocation: { context: [...plain.invocation.context, extra] } }));
    expect(fingerprinter.diff(none, some)).toEqual(['extraContext']);
    await writeFile(join(dir, 'extra-context/r1/note.md'), 'use sessions');
    const edited = await fingerprinter.fingerprint(request(dir, { invocation: { context: [...plain.invocation.context, extra] } }));
    expect(fingerprinter.diff(some, edited)).toEqual(['extraContext']);
  });

  it('counts repo context as its own component, told apart by origin, never by label', async () => {
    const dir = await runFolder('20261223-1412-a3f');
    await mkdir(join(dir, 'pipeline/context/repos/backend'), { recursive: true });
    await writeFile(join(dir, 'pipeline/context/repos/backend/AGENTS.md'), 'Use tabs.');
    const plain = request(dir);
    const repo = { label: 'Context for repo backend: AGENTS.md', path: join(dir, 'pipeline/context/repos/backend/AGENTS.md'), origin: 'repo-context' as const };
    const withRepo = () => fingerprinter.fingerprint(request(dir, { invocation: { context: [repo, ...plain.invocation.context] } }));
    const none = await fingerprinter.fingerprint(plain);
    const some = await withRepo();
    expect(fingerprinter.diff(none, some)).toEqual(['repoContext']);
    await writeFile(join(dir, 'pipeline/context/repos/backend/AGENTS.md'), 'Use spaces.');
    expect(fingerprinter.diff(some, await withRepo())).toEqual(['repoContext']);
    // The same file declared by the step counts as declared context.
    const declared = await fingerprinter.fingerprint(request(dir, { invocation: { context: [{ ...repo, origin: 'declared' }, ...plain.invocation.context] } }));
    expect(fingerprinter.diff(none, declared)).toEqual(['context']);
  });

  it('reads a fingerprint without the repoContext component as one without repo context', async () => {
    const fp = await fingerprinter.fingerprint(request(await runFolder('20261223-1412-a3f')));
    const { repoContext: _gone, ...older } = fp.components;
    expect(fingerprinter.diff({ hash: 'old', components: older as typeof fp.components }, fp)).toEqual([]);
  });

  it('reads a v1 fingerprint without the extraContext component as one without extra context', async () => {
    const fp = await fingerprinter.fingerprint(request(await runFolder('20261223-1412-a3f')));
    const { extraContext: _gone, basis: _alsoGone, ...older } = fp.components;
    expect(fingerprinter.diff({ hash: 'old', components: older as typeof fp.components }, fp)).toEqual([]);
  });

  it('counts what a patched node patched as `basis`, and its previous outputs not as context', async () => {
    const dir = await runFolder('20261223-1412-a3f');
    await mkdir(join(dir, 'steps/impl/out'), { recursive: true });
    await writeFile(join(dir, 'steps/impl/out/plan.md'), 'old plan');
    const plain = request(dir);
    const previous = { label: 'Your previous output plan', path: join(dir, 'steps/impl/out/plan.md'), origin: 'previous-output' as const };
    const none = await fingerprinter.fingerprint(plain);
    const patched = await fingerprinter.fingerprint({ ...request(dir, { invocation: { context: [...plain.invocation.context, previous] } }), basis: { fingerprint: 'abc', commits: { a: { from: 'a1', to: 'a2' } } } });
    expect(fingerprinter.diff(none, patched)).toEqual(['basis']);
  });
});
