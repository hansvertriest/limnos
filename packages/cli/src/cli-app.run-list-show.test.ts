// `limnos run`, `list` and `show` against the real engine on throwaway git repos.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '@limnos/engine';
import type { Engine, RunRequest } from '@limnos/engine';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliApp } from './cli-app.js';
import { EXIT_FAILED, EXIT_INTERRUPTED, EXIT_OK, EXIT_USAGE } from './support/command.js';
import { ListCommand } from './commands/list-command.js';
import { RerunCommand } from './commands/rerun-command.js';
import { RunCommand } from './commands/run-command.js';
import { ShowCommand } from './commands/show-command.js';

const fixture = fileURLToPath(new URL('../../engine/fixtures/project/pipelines/command-demo.yaml', import.meta.url));
let root: string;

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

async function repo(name: string): Promise<void> {
  const path = join(root, name);
  await mkdir(path);
  git(path, 'init', '--quiet', '--initial-branch=main');
  git(path, 'config', 'user.name', 'Test');
  git(path, 'config', 'user.email', 'test@example.com');
  await writeFile(join(path, 'README.md'), name);
  git(path, 'add', '--all');
  git(path, 'commit', '--quiet', '-m', 'initial');
}

async function cli(...argv: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  const app = new CliApp([new RunCommand(), new ListCommand(), new ShowCommand()], { cwd: root, out: t => (out += `${t}\n`), err: t => (out += `${t}\n`) });
  return { code: await app.main(argv), out };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'limnos-cli-')));
  await repo('a');
  await repo('b');
  await mkdir(join(root, 'pipelines'));
  await copyFile(fixture, join(root, 'pipelines/command-demo.yaml'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('limnos run, list and show', () => {
  it('runs a pipeline with live progress, then lists and shows it', async () => {
    const run = await cli('run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--repo', 'b=b', '--input', 'note=hey');
    expect(run.code).toBe(EXIT_OK);
    const id = /^run (\S+)/.exec(run.out)?.[1] ?? '';
    // No file input is given, so the run keeps the old id format (no scoping-doc slug).
    expect(id).toMatch(/^\d{8}-\d{4}-[0-9a-f]{3}$/);
    expect(run.out).toContain('  ✓ write-a');
    expect(run.out).toContain(`branch a  limnos/${id}`);
    expect(run.out).toMatch(/↳ b {2}[0-9a-f]{7} {2}limnos\(write-b\)/);
    expect(run.out).toMatch(new RegExp(`✓ run ${id} succeeded`));
    expect(git(join(root, 'a'), 'show', `limnos/${id}/run:note.txt`)).toBe('hey');

    const list = await cli('list');
    expect(list.out).toMatch(new RegExp(`^ID +PIPELINE +STATUS.*\\n${id} +command-demo +succeeded`));
    const json = JSON.parse((await cli('list', '--json', '--limit', '1')).out) as { id: string }[];
    expect(json.map(r => r.id)).toEqual([id]);

    const show = await cli('show', id);
    expect(show.out).toContain(`run ${id}  command-demo  succeeded`);
    expect(show.out).toContain('  ✓ write-a  command  succeeded');
    expect(show.out).toContain(`    limnos/${id}/run @ ${git(join(root, 'b'), 'rev-parse', '--short=7', `limnos/${id}/run`)}`);
    const onlyB = await cli('show', id, '--repo', 'b');
    expect(onlyB.out).not.toContain('commit a ');
    expect(onlyB.out).toContain('commit b ');

    const step = await cli('show', id, '--step', 'list');
    expect(step.out).toContain(`--- files  runs/${id}/steps/list/out/files.txt`);
    expect(step.out).toContain('note.txt');
    const transcript = await cli('show', id, '--step', 'list', '--transcript');
    expect(transcript.out).toContain(`--- stdout\nhi from ${id}`);
    const showJson = JSON.parse((await cli('show', id, '--json')).out) as { run: { id: string }; steps: unknown[]; refs: Record<string, unknown> };
    expect([showJson.run.id, showJson.steps.length, Object.keys(showJson.refs)]).toEqual([id, 4, ['a', 'b']]);
  });

  it('cancels the run on Ctrl-C: the step and the run end failed, and the exit code is 130', async () => {
    const yaml = await readFile(join(root, 'pipelines/command-demo.yaml'), 'utf8');
    await writeFile(join(root, 'pipelines/slow.yaml'), yaml.replace('name: command-demo', 'name: slow').replace('run: ls {{repos.a.path}}', 'run: sleep 30 && ls {{repos.a.path}}'));
    let interrupt: () => void = () => undefined;
    let listening = 0;
    let out = '';
    const app = new CliApp([new RunCommand(), new ShowCommand()], {
      cwd: root,
      out: t => {
        out += `${t}\n`;
        if (t.includes('list')) {
          setTimeout(() => interrupt(), 50);
        }
      },
      err: t => (out += `${t}\n`),
      interrupts: listener => {
        interrupt = listener;
        listening++;
        return () => {
          listening--;
        };
      },
    });
    const code = await app.main(['run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b']);
    expect(code).toBe(EXIT_INTERRUPTED);
    expect(listening).toBe(0);
    expect(out).toContain('limnos: cancelling');
    expect(out).toContain('the run was cancelled');
    const id = /^run (\S+)/.exec(out)?.[1] ?? '';
    const show = await cli('show', id, '--json');
    const details = JSON.parse(show.out) as { run: { status: string }; steps: { path: string; status: string }[] };
    expect(details.run.status).toBe('failed');
    expect(details.steps.map(s => `${s.path} ${s.status}`)).toEqual(['write-a succeeded', 'list failed', 'write-b skipped', 'check skipped']);
  });

  it('forces the cancel on a second Ctrl-C when the step ignores SIGTERM, and still saves the run as failed', async () => {
    const yaml = await readFile(join(root, 'pipelines/command-demo.yaml'), 'utf8');
    await writeFile(join(root, 'pipelines/stubborn.yaml'), yaml.replace('name: command-demo', 'name: stubborn').replace('run: ls {{repos.a.path}}', 'run: trap "" TERM; sleep 60; ls {{repos.a.path}}'));
    let interrupt: () => void = () => undefined;
    let out = '';
    const app = new CliApp([new RunCommand(), new ShowCommand()], {
      cwd: root,
      out: t => {
        out += `${t}\n`;
        if (t.includes('list')) {
          setTimeout(() => interrupt(), 100);
          setTimeout(() => interrupt(), 400);
        }
      },
      err: t => (out += `${t}\n`),
      interrupts: listener => {
        interrupt = listener;
        return () => undefined;
      },
    });
    const started = Date.now();
    const code = await app.main(['run', 'pipelines/stubborn.yaml', '--repo', 'a=a', '--repo', 'b=b']);
    // Well under the 5 s grace period: the second Ctrl-C killed the step.
    expect(Date.now() - started).toBeLessThan(4000);
    expect(code).toBe(EXIT_INTERRUPTED);
    expect(out).toContain('limnos: forcing');
    const id = /^run (\S+)/.exec(out)?.[1] ?? '';
    const details = JSON.parse((await cli('show', id, '--json')).out) as { run: { status: string } };
    expect(details.run.status).toBe('failed');
  });

  it('stops after --to and fails clearly on bad requests', async () => {
    const quiet = await cli('run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--repo', 'b=b', '--to', 'list', '--quiet');
    expect(quiet.code).toBe(EXIT_OK);
    expect(quiet.out.trim().split('\n')).toHaveLength(1);

    const bad = await cli('run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--to', 'nope');
    expect(bad.code).toBe(EXIT_FAILED);
    expect(bad.out).toContain('FAILED  pipelines/command-demo.yaml  the run was not started');
    expect(bad.out).toContain('repos.b  missing-repo');
    expect((await cli('run', 'pipelines/command-demo.yaml', '--repo', 'a')).code).toBe(EXIT_USAGE);
    expect((await cli('show', 'nope')).code).toBe(EXIT_FAILED);
    expect((await cli('show', 'x', '--transcript')).code).toBe(EXIT_USAGE);
    expect((await cli('list', '--limit', '0')).code).toBe(EXIT_USAGE);
    expect((await cli('list')).out).toContain('command-demo');
  });
});

describe('limnos run --base', () => {
  /** The CLI on a real engine, recording each run request it is handed. */
  async function spiedCli(requests: RunRequest[], ...argv: string[]): Promise<{ code: number; out: string }> {
    let out = '';
    const app = new CliApp([new RunCommand(), new RerunCommand()], {
      cwd: root,
      out: t => (out += `${t}\n`),
      err: t => (out += `${t}\n`),
      createEngine: config => {
        const engine = createEngine(config);
        return Object.assign(Object.create(engine) as Engine, {
          startRun: (request: RunRequest) => {
            requests.push(request);
            return engine.startRun(request);
          },
        });
      },
    });
    return { code: await app.main(argv), out };
  }

  it('passes each --base to the engine as written and starts each repo from it', async () => {
    git(join(root, 'a'), 'checkout', '--quiet', '-b', 'feature-x');
    git(join(root, 'a'), 'commit', '--quiet', '--allow-empty', '-m', 'feature');
    git(join(root, 'a'), 'checkout', '--quiet', 'main');
    const requests: RunRequest[] = [];
    const run = await spiedCli(requests, 'run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--repo', 'b=b', '--base', 'a=feature-x', '--base', 'b=main', '--quiet');
    expect(run.code).toBe(EXIT_OK);
    expect(requests[0]?.bases).toEqual({ a: 'feature-x', b: 'main' });
    const id = /run (\S+) succeeded/.exec(run.out)?.[1] ?? '';
    const record = JSON.parse(await readFile(join(root, 'runs', id, 'run.json'), 'utf8')) as { repos: Record<string, { base: string; baseSha: string }> };
    expect(record.repos['a']).toMatchObject({ base: 'feature-x', baseSha: git(join(root, 'a'), 'rev-parse', 'feature-x') });
  });

  it('splits at the first `=`, refuses a repo named twice, and has no --base on rerun', async () => {
    const requests: RunRequest[] = [];
    const odd = await spiedCli(requests, 'run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--repo', 'b=b', '--base', 'a=x=y');
    expect(requests[0]?.bases).toEqual({ a: 'x=y' });
    expect(odd.code).toBe(EXIT_FAILED);
    expect(odd.out).toContain('bases.a  unknown-ref');
    expect(odd.out).toContain('x=y');

    const twice = await spiedCli(requests, 'run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--repo', 'b=b', '--base', 'a=main', '--base', 'a=dev');
    expect(twice.code).toBe(EXIT_USAGE);
    expect(twice.out).toContain('--base names `a` twice');
    expect(requests).toHaveLength(1);

    const rerun = await spiedCli(requests, 'rerun', 'some-run', '--from', 'write-a', '--base', 'a=main');
    expect(rerun.code).toBe(EXIT_USAGE);
    expect(rerun.out).toContain('--base');
  });
});

describe('limnos run and show with a foreach stack', () => {
  const stackFixture = fileURLToPath(new URL('../../engine/fixtures/project/pipelines/stack-demo.yaml', import.meta.url));
  const slices = { slices: [{ id: 'model', title: 'Model', description: '', repos: ['a'] }, { id: 'api', title: 'API', description: '' }] };

  /** The CLI on an engine whose agent steps (the slicer) write a fixed slice list. */
  async function stackCli(...argv: string[]): Promise<{ code: number; out: string }> {
    let out = '';
    const app = new CliApp([new RunCommand(), new RerunCommand(), new ListCommand(), new ShowCommand()], {
      cwd: root,
      out: t => (out += `${t}\n`),
      err: t => (out += `${t}\n`),
      createEngine: config => createEngine({
        ...config,
        overrides: {
          executors: {
            agent: {
              async execute(invocation) {
                await writeFile(join(invocation.outputDir, 'slices.json'), JSON.stringify(slices));
                return { ok: true, finalMessage: 'sliced', durationMs: 1 };
              },
            },
          },
        },
      }),
    });
    return { code: await app.main(argv), out };
  }

  it('shows slice headers in progress, the slice tree, slice branches per repo and one slice', async () => {
    await copyFile(stackFixture, join(root, 'pipelines/stack-demo.yaml'));
    const run = await stackCli('run', 'pipelines/stack-demo.yaml', '--repo', 'a=a', '--repo', 'b=b');
    expect(run.code).toBe(EXIT_OK);
    const id = /run (\S+)/.exec(run.out)?.[1] ?? '';
    expect(run.out).toContain('  ▸ build/01-model  Model');
    expect(run.out).toContain(`    branch a  limnos/${id}/01-model @ `);

    const show = await stackCli('show', id);
    expect(show.out).toContain('    ✓ build/01-model  slice  succeeded\n      ✓ build/01-model/implement  command  succeeded');
    const sha = (repo: string, key: string) => git(join(root, repo), 'rev-parse', '--short=7', `limnos/${id}/${key}`);
    expect(show.out).toContain(`    01-model  limnos/${id}/01-model @ ${sha('a', '01-model')}\n    02-api  limnos/${id}/02-api @ ${sha('a', '02-api')}`);
    expect(show.out).toContain(`    limnos/${id}/run @ ${sha('b', 'run')}  worktree runs/${id}/workspace/b\n    02-api  limnos/${id}/02-api @ ${sha('b', '02-api')}`);

    for (const step of ['build:02', 'build:api']) {
      const slice = await stackCli('show', id, '--step', step);
      expect(slice.out.trim().split('\n').filter(line => line.includes('✓')).map(line => line.trim().split('  ')[0])).toEqual([
        '✓ build/02-api', '✓ build/02-api/implement', '✓ build/02-api/check',
      ]);
    }
    const one = await stackCli('show', id, '--step', 'build:02/implement');
    expect(one.code).toBe(EXIT_OK);
    expect(one.out).toContain(`--- note  runs/${id}/steps/build/02-api/implement/out/note.txt\n2 limnos/${id}/02-api`);
    expect((await stackCli('show', id, '--step', 'build:05')).code).toBe(EXIT_FAILED);
  });

  it('reruns from a slice: reused steps, the parent and the point in progress, show and list', async () => {
    await copyFile(stackFixture, join(root, 'pipelines/stack-demo.yaml'));
    const parent = /run (\S+)/.exec((await stackCli('run', 'pipelines/stack-demo.yaml', '--repo', 'a=a', '--repo', 'b=b')).out)?.[1] ?? '';
    const rerun = await stackCli('rerun', parent, '--from', 'build:02');
    expect(rerun.code).toBe(EXIT_OK);
    const id = /run (\S+)/.exec(rerun.out)?.[1] ?? '';
    expect(id).not.toBe(parent);
    expect(rerun.out).toContain(`  rerun of ${parent} from build:02`);
    expect(rerun.out).toContain(`  = prepare reused from ${parent}`);
    expect(rerun.out).toContain(`      = build/01-model/implement reused from ${parent}`);
    expect(rerun.out).toContain('  ▸ build/02-api  API');
    expect(rerun.out).not.toContain('build/01-model  Model');

    const show = await stackCli('show', id);
    expect(show.out).toContain(`  rerun of ${parent} from build:02`);
    expect(show.out).toContain(`    = build/01-model  slice  reused\n      = build/01-model/implement  command  reused from ${parent}`);
    expect(show.out).toContain('    ✓ build/02-api  slice  succeeded');
    const list = await stackCli('list');
    expect(list.out.split('\n').find(line => line.startsWith(id))).toContain(parent);
  });

  it('reruns with extra context: show lists it with the mode, list marks the run', async () => {
    await copyFile(stackFixture, join(root, 'pipelines/stack-demo.yaml'));
    await writeFile(join(root, 'extra.md'), 'more\n');
    const parent = /run (\S+)/.exec((await stackCli('run', 'pipelines/stack-demo.yaml', '--repo', 'a=a', '--repo', 'b=b')).out)?.[1] ?? '';
    const rerun = await stackCli('rerun', parent, '--from', 'build', '--context-text', 'Use JWT.', '--context-text', 'Keep it small.', '--context-file', 'extra.md');
    expect(rerun.code).toBe(EXIT_OK);
    const id = /run (\S+)/.exec(rerun.out)?.[1] ?? '';
    const show = await stackCli('show', id);
    expect(show.out).toContain(`  rerun of ${parent} from build  mode reforge`);
    expect(show.out).toContain([
      'extra context',
      '  text  "Use JWT."  (this run)',
      '  text  "Keep it small."  (this run)',
      `  file  runs/${id}/extra-context/${id}/extra.md  (this run, from extra.md)`,
    ].join('\n'));
    const list = await stackCli('list');
    expect(list.out.split('\n').find(line => line.startsWith(id))).toContain('reforge +context');
    expect(list.out.split('\n').find(line => line.startsWith(parent))).not.toContain('+context');
    const outside = await stackCli('rerun', parent, '--from', 'build', '--context-file', '../x.md');
    expect(outside.code).toBe(EXIT_FAILED);
    expect(outside.out).toContain('extraContext.files[0]');
  });

  it('refuses a rerun without --from, with a bad point or with an unknown slice', async () => {
    await copyFile(stackFixture, join(root, 'pipelines/stack-demo.yaml'));
    const parent = /run (\S+)/.exec((await stackCli('run', 'pipelines/stack-demo.yaml', '--repo', 'a=a', '--repo', 'b=b')).out)?.[1] ?? '';
    const missing = await stackCli('rerun', parent);
    expect(missing).toMatchObject({ code: EXIT_USAGE });
    expect(missing.out).toContain('limnos rerun: --from is required');
    expect((await stackCli('rerun', parent, '--from', 'build:')).code).toBe(EXIT_USAGE);
    const unknown = await stackCli('rerun', parent, '--from', 'build:07');
    expect(unknown.code).toBe(EXIT_FAILED);
    expect(unknown.out).toContain(`FAILED  rerun of ${parent}  the run was not started`);
    expect(unknown.out).toContain('no slice index 7 in a list of 2');
  });

  it('rerun --patch: needs extra context, previews the replay, and show marks the patched nodes', async () => {
    await copyFile(stackFixture, join(root, 'pipelines/stack-demo.yaml'));
    const parent = /run (\S+)/.exec((await stackCli('run', 'pipelines/stack-demo.yaml', '--repo', 'a=a', '--repo', 'b=b')).out)?.[1] ?? '';
    const bare = await stackCli('rerun', parent, '--from', 'build:02', '--patch');
    expect(bare.code).toBe(EXIT_FAILED);
    expect(bare.out).toContain('a patch needs extra context');

    const dry = await stackCli('rerun', parent, '--from', 'build:02', '--patch', '--context-text', 'Name it better.', '--dry-run');
    expect(dry.code).toBe(EXIT_OK);
    expect(dry.out).toContain(`rerun preview of ${parent} from build:02  mode patch`);
    expect(dry.out).toContain('      ~ build/02-api/implement  command  patch');
    expect(dry.out).toMatch(/replay\n {2}\w+ {2}build\/02-api\/implement {2}1 commit: [0-9a-f]{7}/);

    const rerun = await stackCli('rerun', parent, '--from', 'build:02', '--patch', '--context-text', 'Name it better.');
    expect(rerun.code).toBe(EXIT_OK);
    const id = /run (\S+)/.exec(rerun.out)?.[1] ?? '';
    const show = await stackCli('show', id);
    expect(show.out).toContain(`  rerun of ${parent} from build:02  mode patch`);
    expect(show.out).toMatch(new RegExp(`build/02-api/implement {2}command {2}succeeded {2}patched from ${parent}`));
    expect(show.out).toMatch(/ {10}replayed \w+ {2}[0-9a-f]{7}/);
  });

  it('rerun --dry-run prints the preview, as text or JSON, and starts nothing', async () => {
    await copyFile(stackFixture, join(root, 'pipelines/stack-demo.yaml'));
    const parent = /run (\S+)/.exec((await stackCli('run', 'pipelines/stack-demo.yaml', '--repo', 'a=a', '--repo', 'b=b')).out)?.[1] ?? '';
    const branches = git(join(root, 'a'), 'branch', '--list');
    const dry = await stackCli('rerun', parent, '--from', 'build:02', '--context-text', 'Use JWT.', '--dry-run');
    expect(dry.code).toBe(EXIT_OK);
    const sha = (key: string) => git(join(root, 'a'), 'rev-parse', '--short=7', `limnos/${parent}/${key}`);
    expect(dry.out).toContain(`rerun preview of ${parent} from build:02  mode reforge  (nothing was started)`);
    expect(dry.out).toContain([
      'steps',
      `  = prepare  command  reuse from ${parent}`,
      `  = slice  agent  reuse from ${parent}`,
      '  ▸ build  stack  run',
      `      = build/01-model/implement  command  reuse from ${parent}`,
      `      = build/01-model/check  command  reuse from ${parent}`,
      '      ▸ build/02-api/implement  command  run',
    ].join('\n'));
    expect(dry.out).toContain(`restore\n  a  run branch @ ${sha('run')}\n    01-model @ ${sha('01-model')}`);
    expect(dry.out).toContain('extra context\n  text  "Use JWT."  (this rerun)');
    expect((await stackCli('list')).out.trim().split('\n')).toHaveLength(2);
    expect(git(join(root, 'a'), 'branch', '--list')).toBe(branches);

    const json = await stackCli('rerun', parent, '--from', 'slice', '--dry-run', '--json');
    expect(json.code).toBe(EXIT_OK);
    const preview = JSON.parse(json.out) as { from: string; nodes: { path: string; action: string; slicesRegenerated?: boolean }[] };
    expect(preview.from).toBe('slice');
    expect(preview.nodes.map(node => `${node.path} ${node.action}${node.slicesRegenerated === true ? ' regenerated' : ''}`)).toEqual(['prepare reuse', 'slice run', 'build run regenerated', 'report run']);

    const bad = await stackCli('rerun', parent, '--from', 'build:07', '--dry-run');
    expect(bad.code).toBe(EXIT_FAILED);
    expect(bad.out).toContain(`FAILED  rerun of ${parent}  the run was not started`);
    expect((await stackCli('rerun', parent, '--from', 'build', '--json')).code).toBe(EXIT_USAGE);
  });
});
