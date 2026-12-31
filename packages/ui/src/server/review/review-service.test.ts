// The review service against the real engine on a throwaway project: command steps (scripted, no
// shell) edit a fixture NestJS repo, the engine commits, and the review reads it back with dyffle.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createEngine } from '@limnos/engine';
import type { Engine } from '@limnos/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScriptedExecutor, seedRepo, testProject } from '../../testing/ui-test-kit.js';
import type { RepoEdits, TestProject } from '../../testing/ui-test-kit.js';
import { AnalysisJobs } from './analysis-jobs.js';
import { InlineChangeAnalyzer } from './change-analyzer.js';
import { DYFFLE_VERSION, REVIEW_CACHE_DIR, ReviewCache } from './review-cache.js';
import { GitRepo } from './git-repo.js';
import { ReviewService } from './review-service.js';

const PIPELINE = `name: review-demo
inputs:
  a: { type: git, base: main }
steps:
  - id: scope
    kind: command
    run: scope
    git: { commit: none }
  - id: build
    kind: command
    run: build
  - id: polish
    kind: command
    run: polish
`;

const SERVICE = `import { Injectable } from '@nestjs/common';

@Injectable()
export class OrdersService {
  priceFor(amount: number): number {
    return amount * 2;
  }

  legacyTotal(amount: number): number {
    return amount;
  }
}
`;

const NEST: Readonly<Record<string, string>> = {
  'package.json': JSON.stringify({ name: 'fixture', dependencies: { '@nestjs/common': '^10.0.0', '@nestjs/core': '^10.0.0' } }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2021', module: 'commonjs', experimentalDecorators: true } }),
  'src/orders/orders.service.ts': SERVICE,
  'src/orders/orders.controller.ts': `import { Controller, Get, Param } from '@nestjs/common';
import { OrdersService } from './orders.service';

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get(':amount')
  price(@Param('amount') amount: string): number {
    return this.orders.priceFor(Number(amount));
  }
}
`,
  'src/orders/orders.module.ts': `import { Module } from '@nestjs/common';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

@Module({ controllers: [OrdersController], providers: [OrdersService], exports: [OrdersService] })
export class OrdersModule {}
`,
  'src/invoice/invoice.service.ts': `import { Injectable } from '@nestjs/common';
import { OrdersService } from '../orders/orders.service';

@Injectable()
export class InvoiceService {
  constructor(private readonly orders: OrdersService) {}

  total(amount: number): number {
    return this.orders.legacyTotal(amount);
  }
}
`,
};

/** `build` changes priceFor's signature; `polish` removes legacyTotal, which InvoiceService still calls. */
const EDITS: Readonly<Record<string, RepoEdits>> = {
  build: { a: { 'src/orders/orders.service.ts': SERVICE.replace('priceFor(amount: number): number {\n    return amount * 2;', 'priceFor(amount: number, discountCode?: string): number {\n    return discountCode ? amount : amount * 2;') } },
  polish: {
    a: {
      'src/orders/orders.service.ts': SERVICE
        .replace('priceFor(amount: number): number {\n    return amount * 2;', 'priceFor(amount: number, discountCode?: string): number {\n    return discountCode ? amount : amount * 2;')
        .replace('\n  legacyTotal(amount: number): number {\n    return amount;\n  }\n', ''),
      'notes.txt': 'done\n',
    },
  },
};

let project: TestProject;
let engine: Engine;
let jobs: AnalysisJobs;
let reviews: ReviewService;

async function setUp(executor: ScriptedExecutor): Promise<void> {
  await writeFile(join(project.root, 'pipelines/review-demo.yaml'), PIPELINE);
  engine = createEngine({ projectRoot: project.root, runsDir: join(project.root, 'runs'), overrides: { executors: { command: executor, agent: executor } } });
  jobs = new AnalysisJobs(new InlineChangeAnalyzer(), new ReviewCache(join(project.root, REVIEW_CACHE_DIR)));
  reviews = new ReviewService(engine, jobs);
}

async function runDemo(): Promise<string> {
  const started = await engine.startRun({ pipeline: 'pipelines/review-demo.yaml', repos: { a: 'a' } });
  if (!started.ok) {
    throw new Error(JSON.stringify(started.errors));
  }
  await started.handle.done;
  return started.handle.runId;
}

/** Asks until the checks are no longer indexing, as the browser would poll. */
async function ready(runId: string): Promise<NonNullable<Awaited<ReturnType<ReviewService['review']>>>> {
  for (;;) {
    const review = await reviews.review(runId, 'a');
    if (review === undefined) {
      throw new Error('no review');
    }
    if (review.summary.checks.status !== 'indexing') {
      return review;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

beforeEach(async () => {
  project = await testProject();
});

afterEach(async () => {
  await project.remove();
});

describe('a NestJS repo', () => {
  beforeEach(async () => {
    await seedRepo(project, NEST);
    await setUp(new ScriptedExecutor(EDITS));
  });

  it('lists the PR at once with the plain counts, checks indexing in the background', async () => {
    const runId = await runDemo();
    const list = await reviews.list(runId);
    expect(list?.partial).toBe(false);
    expect(list?.prs).toHaveLength(1);
    const pr = list?.prs[0];
    expect(pr).toMatchObject({ id: 'a', repo: 'a', base: 'main', headBranch: `limnos/${runId}/run`, commits: 2, files: 2, steps: ['build', 'polish'] });
    expect(pr?.checks.status).toBe('indexing');
    expect(pr?.counts).toBeUndefined();
  });

  it('reviews the PR with dyffle: symbols, findings and the step that made each change', async () => {
    const runId = await runDemo();
    const review = await ready(runId);
    expect(review.summary.checks).toEqual({ status: 'ready' });
    expect(review.summary.counts).toMatchObject({ symbols: { added: 0, modified: 2, removed: 1 }, brokenReferences: 1, signatureChanges: 1, affectedRoutes: 1, untested: 1, needsLook: 2 });
    expect(review.steps.map(step => [step.path, step.label, step.commits.length])).toEqual([['build', 'build', 1], ['polish', 'polish', 1]]);
    expect(review.commits.map(commit => commit.step)).toEqual(['build', 'polish']);
    expect(review.files.map(file => [file.path, file.status, file.steps])).toEqual([
      ['notes.txt', 'added', ['polish']],
      ['src/orders/orders.service.ts', 'modified', ['build', 'polish']],
    ]);

    const service = review.files[1];
    const priceFor = service?.symbols.find(symbol => symbol.name === 'OrdersService.priceFor');
    expect(priceFor).toMatchObject({ status: 'modified', kind: 'method', parent: 'src/orders/orders.service.ts#OrdersService', steps: ['build'] });
    expect(priceFor?.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'signature', severity: 'warn', after: '(amount: number, discountCode?: string): number', callersOutside: [expect.objectContaining({ name: 'OrdersController.price', file: 'src/orders/orders.controller.ts' })] }),
      expect.objectContaining({ kind: 'route', route: 'GET /orders/:amount' }),
      { kind: 'untested', severity: 'warn' },
    ]));
    const legacy = service?.symbols.find(symbol => symbol.name === 'OrdersService.legacyTotal');
    expect(legacy).toMatchObject({ status: 'removed', steps: ['polish'] });
    expect(legacy?.findings).toEqual([{ kind: 'broken-reference', severity: 'warn', callers: [expect.objectContaining({ name: 'InvoiceService.total', line: 8 })] }]);
    expect(legacy?.hunks.every(hunk => hunk.lines.filter(line => line.t !== ' ').every(line => line.t === '-'))).toBe(true);
    // The plain file stays a plain diff, attributed all the same.
    expect(review.files[0]?.symbols).toEqual([]);
    expect(review.files[0]?.hunks[0]?.steps).toEqual(['polish']);
  });

  it('caches the base index and the analysis on disk, keyed by commit', async () => {
    const runId = await runDemo();
    const review = await ready(runId);
    const cache = new ReviewCache(join(project.root, REVIEW_CACHE_DIR));
    expect(cache.readSync(cache.basePath(review.summary.baseSha))?.kind).toBe('base');
    // Keyed by the dyffle version and the review format, so an upgrade never reads an old index.
    expect(cache.basePath(review.summary.baseSha)).toBe(join(project.root, REVIEW_CACHE_DIR, `dyffle-${DYFFLE_VERSION}.f1`, `base-${review.summary.baseSha}.json`));
    expect(DYFFLE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(cache.hasChange(review.summary.baseSha, review.summary.headSha)).toBe(true);
    // The head is kept as a base index too: a stack's next PR starts from it.
    expect(cache.readSync(cache.basePath(review.summary.headSha))?.kind).toBe('base');
    // dyffle's pages get the merged index, with its checks, once it is ready.
    const shown = await reviews.viewerIndex(runId, 'a');
    expect(shown?.checks.status).toBe('ready');
    expect((JSON.parse(shown?.json ?? '{}') as { checks?: { danglingReferences: unknown[] } }).checks?.danglingReferences).toHaveLength(1);
    expect(shown?.stats).toMatchObject({ files: 2 });
    expect(await reviews.source(runId, 'a', 'src/invoice/invoice.service.ts')).toContain('InvoiceService');
    // A new server (fresh jobs) answers ready at once from the cache.
    const fresh = new ReviewService(engine, new AnalysisJobs(new InlineChangeAnalyzer(), cache));
    expect((await fresh.review(runId, 'a'))?.summary.checks.status).toBe('ready');
  });

  it('keeps a built review: asking again blames nothing, and a new server builds it once', async () => {
    const runId = await runDemo();
    await ready(runId);
    let blames = 0;
    const counting = new ReviewService(engine, jobs, dir => {
      const git = new GitRepo(dir);
      return Object.assign(Object.create(git) as GitRepo, {
        blame: (head: string, path: string) => {
          blames += 1;
          return git.blame(head, path);
        },
      });
    });
    const first = await counting.review(runId, 'a');
    expect(first?.summary.checks.status).toBe('ready');
    const afterFirst = blames;
    expect(afterFirst).toBe(2);
    expect(await counting.review(runId, 'a')).toBe(first);
    expect(await counting.review(runId, 'a')).toBe(first);
    expect(blames).toBe(afterFirst);
  });

  it('reviews a running run as far as it is committed, flagged partial', async () => {
    const executor = new ScriptedExecutor(EDITS, ['polish']);
    await setUp(executor);
    const started = await engine.startRun({ pipeline: 'pipelines/review-demo.yaml', repos: { a: 'a' } });
    if (!started.ok) {
      throw new Error('not started');
    }
    for (;;) {
      const run = await engine.getRun(started.handle.runId);
      if (run?.steps.find(step => step.path === 'polish')?.status === 'running') {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const list = await reviews.list(started.handle.runId);
    expect(list).toMatchObject({ runStatus: 'running', partial: true });
    expect(list?.prs[0]).toMatchObject({ partial: true, commits: 1, steps: ['build'] });
    executor.release();
    await started.handle.done;
    await jobs.settled({ repoDir: join(project.root, 'a'), nodeModulesFrom: [], base: list?.prs[0]?.baseSha ?? '', head: list?.prs[0]?.headSha ?? '' });
  });

  it('answers undefined for an unknown run or repo', async () => {
    const runId = await runDemo();
    expect(await reviews.list('nope')).toBeUndefined();
    expect(await reviews.review(runId, 'nope')).toBeUndefined();
  });
});

describe('a run with a stack', () => {
  const STACK = `name: stack-review
inputs:
  a: { type: git, base: main }
steps:
  - id: prepare
    kind: command
    run: prepare
  - id: slice
    kind: agent
    prompt: Slice the work.
    git: { commit: none }
    outputs:
      - { name: slices, file: slices.json, type: slices }
  - id: build
    foreach:
      slices: { step: slice, output: slices }
    steps:
      - id: implement
        kind: command
        run: implement {{slice.id}}
`;

  it('makes one PR per slice: PR 2 holds only slice 2\'s changes, against slice 1\'s head', async () => {
    await seedRepo(project, { 'app.txt': 'one\n' });
    await setUp(new ScriptedExecutor(
      {
        'prepare': { a: { 'prepare.txt': 'p\n' } },
        'implement model': { a: { 'model.txt': 'm\n' } },
        'implement api': { a: { 'api.txt': 'a\n' } },
      },
      [],
      { 'Slice the work.': { 'slices.json': JSON.stringify({ slices: [{ id: 'model', title: 'Data model', description: 'd' }, { id: 'api', title: 'API', description: 'd' }] }) } },
    ));
    await writeFile(join(project.root, 'pipelines/stack-review.yaml'), STACK);
    const started = await engine.startRun({ pipeline: 'pipelines/stack-review.yaml', repos: { a: 'a' } });
    if (!started.ok) {
      throw new Error(JSON.stringify(started.errors));
    }
    const run = await started.handle.done;
    expect(run.status).toBe('succeeded');

    const list = await reviews.list(run.id);
    expect(list?.prs.map(pr => [pr.id, pr.slice?.title, pr.base, pr.headBranch, pr.commits, pr.files, pr.steps])).toEqual([
      ['a:1', 'Data model', 'main', `limnos/${run.id}/01-model`, 2, 2, ['prepare', 'build/01-model/implement']],
      ['a:2', 'API', `limnos/${run.id}/01-model`, `limnos/${run.id}/02-api`, 1, 1, ['build/02-api/implement']],
    ]);
    const [first, second] = list?.prs ?? [];
    expect(second?.baseSha).toBe(first?.headSha);
    expect(second?.slice).toEqual({ index: 2, key: '02-api', id: 'api', title: 'API' });

    const review = await reviews.review(run.id, 'a:2');
    expect(review?.summary).toMatchObject({ id: 'a:2', repo: 'a', commits: 1, files: 1, checks: { status: 'unsupported' } });
    expect(review?.steps.map(step => [step.path, step.label, step.sliceTitle])).toEqual([['build/02-api/implement', 'build:02/implement', 'API']]);
    expect(review?.files.map(file => [file.path, file.steps])).toEqual([['api.txt', ['build/02-api/implement']]]);
    expect((await reviews.review(run.id, 'a:1'))?.files.map(file => [file.path, file.steps])).toEqual([
      ['model.txt', ['build/01-model/implement']],
      ['prepare.txt', ['prepare']],
    ]);
    // A repo's first PR keeps the key `a` it had before its first slice branch, and `a` still finds it.
    expect((await reviews.prs(run.id))?.map(pr => [pr.id, pr.key])).toEqual([['a:1', 'a'], ['a:2', 'a:2']]);
    expect((await reviews.pr(run.id, 'a'))?.id).toBe('a:1');
    expect((await reviews.review(run.id, 'a'))?.summary.id).toBe('a:1');
  });

  it('keys a repo\'s PR `a` before its first slice branch exists, as it keys slice 1\'s PR after', async () => {
    await seedRepo(project, { 'app.txt': 'one\n' });
    await setUp(new ScriptedExecutor({ prepare: { a: { 'prepare.txt': 'p\n' } } }));
    await writeFile(join(project.root, 'pipelines/stack-review.yaml'), STACK);
    const started = await engine.startRun({ pipeline: 'pipelines/stack-review.yaml', repos: { a: 'a' }, to: 'prepare' });
    if (!started.ok) {
      throw new Error(JSON.stringify(started.errors));
    }
    const run = await started.handle.done;
    expect((await reviews.prs(run.id))?.map(pr => [pr.id, pr.key, pr.slice])).toEqual([['a', 'a', undefined]]);
  });
});

describe('a repo dyffle does not support', () => {
  beforeEach(async () => {
    await seedRepo(project, { 'app.py': 'print("a")\nprint("b")\n' });
    await setUp(new ScriptedExecutor({
      build: { a: { 'app.py': 'print("a")\nprint("c")\n' } },
      polish: { a: { 'README.md': null } },
    }));
  });

  it('falls back to the plain diff per file, still attributed to steps', async () => {
    const runId = await runDemo();
    const review = await reviews.review(runId, 'a');
    expect(review?.summary.checks.status).toBe('unsupported');
    expect(review?.summary.checks.message).toMatch(/NestJS and Vue/);
    expect(review?.summary.counts).toBeUndefined();
    expect(review?.findings).toEqual([]);
    expect(review?.files.map(file => [file.path, file.status, file.steps, file.symbols.length])).toEqual([
      ['README.md', 'removed', ['polish'], 0],
      ['app.py', 'modified', ['build'], 0],
    ]);
    const hunk = review?.files[1]?.hunks[0];
    expect(hunk?.steps).toEqual(['build']);
    expect(hunk?.lines.filter(line => line.t !== ' ')).toEqual([{ t: '-', text: 'print("b")', o: 2 }, { t: '+', text: 'print("c")', n: 2 }]);
  });

  it('reports a run that changed nothing as an empty PR', async () => {
    await setUp(new ScriptedExecutor({}));
    const runId = await runDemo();
    const list = await reviews.list(runId);
    expect(list?.prs[0]).toMatchObject({ commits: 0, files: 0, steps: [] });
  });
});

describe('a patch rerun under the parent base', () => {
  it('shows only the patch\'s change against the parent\'s branch, and everything against the run base', async () => {
    await seedRepo(project, { 'app.py': 'print("a")\nprint("b")\n' });
    await setUp(new ScriptedExecutor({
      build: { a: { 'app.py': 'print("a")\nprint("c")\n', 'lib.py': 'x = 1\n' } },
      polish: { a: { 'notes.txt': 'done\n' } },
    }));
    const parentId = await runDemo();
    // The rerun's build writes lib.py differently; its polish is replayed with a new SHA.
    await setUp(new ScriptedExecutor({
      build: { a: { 'app.py': 'print("a")\nprint("c")\n', 'lib.py': 'x = 2\n' } },
      polish: { a: { 'notes.txt': 'done\n' } },
    }));
    const started = await engine.rerun({ parent: parentId, from: { step: 'build' }, mode: 'patch', extraContext: { texts: ['Make x 2.'] } });
    if (!started.ok) {
      throw new Error(JSON.stringify(started.errors));
    }
    const run = await started.handle.done;
    expect(run.status, run.error).toBe('succeeded');
    const parentSha = (await engine.getRefs(parentId, 'a'))?.sha;

    // A patch rerun defaults to its parent.
    const list = await reviews.list(run.id);
    expect(list?.base).toEqual({ offered: true, default: 'parent', shown: 'parent', parent: { id: parentId, mode: 'patch' } });
    expect(list?.prs[0]?.resolvedBase).toEqual({ asked: 'parent', used: 'parent', sha: parentSha, label: 'vs patch branch' });
    expect(list?.prs[0]).toMatchObject({ id: 'a', base: `limnos/${parentId}/run`, baseSha: parentSha, files: 1 });

    const patched = await reviews.review(run.id, 'a', 'parent');
    expect(patched?.files.map(file => [file.path, file.steps])).toEqual([['lib.py', ['build']]]);
    // A modified file is no rename: no old path, here or in the diff-only index dyffle's diff view shows while indexing.
    expect(patched?.files[0]).toMatchObject({ status: 'modified' });
    expect(patched?.files[0]?.oldPath).toBeUndefined();
    const interim = JSON.parse((await reviews.viewerIndex(run.id, 'a', 'parent'))?.json ?? '{}') as { pr?: { unindexedFiles: Array<{ oldPath?: string }> } };
    expect(interim.pr?.unindexedFiles.map(file => file.oldPath)).toEqual([undefined]);
    expect(patched?.files[0]?.hunks[0]?.lines.filter(line => line.t !== ' ')).toEqual([{ t: '-', text: 'x = 1', o: 1 }, { t: '+', text: 'x = 2', n: 1 }]);
    // Only the commit the parent doesn't hold: the patched build; the replayed polish is held.
    expect(patched?.commits.map(commit => commit.step)).toEqual(['build']);

    // Kept by the base and head SHAs: asking again builds nothing.
    expect(await reviews.review(run.id, 'a', 'parent')).toBe(patched);

    const whole = await reviews.review(run.id, 'a', 'run');
    expect(whole).not.toBe(patched);
    expect(whole?.summary.resolvedBase).toEqual({ asked: 'run', used: 'run', sha: whole?.summary.baseSha, label: 'vs main' });
    expect(whole?.files.map(file => file.path)).toEqual(['app.py', 'lib.py', 'notes.txt']);
    // The same PR under both bases: its id and key don't change.
    expect((await reviews.pr(run.id, 'a', 'parent'))?.key).toBe((await reviews.pr(run.id, 'a', 'run'))?.key);
    expect((await reviews.list(run.id, 'run'))?.base.shown).toBe('run');
  });

  it('compares each later slice with the parent\'s same slice replayed onto this run\'s previous slice', async () => {
    const STACK = `name: stack-review
inputs:
  a: { type: git, base: main }
steps:
  - id: slice
    kind: agent
    prompt: Slice the work.
    git: { commit: none }
    outputs:
      - { name: slices, file: slices.json, type: slices }
  - id: build
    foreach:
      slices: { step: slice, output: slices }
    steps:
      - id: implement
        kind: command
        run: implement {{slice.id}}
`;
    const slices = { 'Slice the work.': { 'slices.json': JSON.stringify({ slices: ['model', 'api', 'ui'].map(id => ({ id, title: id, description: 'd' })) }) } };
    const edits = (model: string): Record<string, RepoEdits> => ({
      'implement model': { a: { 'model.txt': model } },
      'implement api': { a: { 'api.txt': 'a\n' } },
      'implement ui': { a: { 'ui.txt': 'u\n' } },
    });
    await seedRepo(project, { 'app.txt': 'one\n' });
    await setUp(new ScriptedExecutor(edits('m\n'), [], slices));
    await writeFile(join(project.root, 'pipelines/stack-review.yaml'), STACK);
    const first = await engine.startRun({ pipeline: 'pipelines/stack-review.yaml', repos: { a: 'a' } });
    if (!first.ok) {
      throw new Error(JSON.stringify(first.errors));
    }
    const parentId = (await first.handle.done).id;
    // Only slice 1 changes; slices 2 and 3 are replayed onto it with new SHAs.
    await setUp(new ScriptedExecutor(edits('m2\n'), [], slices));
    const started = await engine.rerun({ parent: parentId, from: { step: 'build', slice: { index: 1 } }, mode: 'patch', extraContext: { texts: ['Model 2.'] } });
    if (!started.ok) {
      throw new Error(JSON.stringify(started.errors));
    }
    const run = await started.handle.done;
    expect(run.status, run.error).toBe('succeeded');
    const parentRefs = await engine.getRefs(parentId, 'a');

    const list = await reviews.list(run.id, 'parent');
    expect(list?.prs.map(pr => [pr.id, pr.files, pr.commits, pr.steps, pr.resolvedBase.used, pr.resolvedBase.fallback])).toEqual([
      ['a:1', 1, 1, ['build/01-model/implement'], 'parent', undefined],
      ['a:2', 0, 0, [], 'parent', undefined],
      ['a:3', 0, 0, [], 'parent', undefined],
    ]);
    // Slice 1 sits on the same base as the parent's: its base is the parent's slice tip as it is.
    expect(list?.prs[0]?.baseSha).toBe(parentRefs?.slices['01-model']?.sha);
    // Slice 2's base is no branch's commit: the parent's slice 2 replayed onto this run's slice 1.
    expect(list?.prs[1]?.baseSha).not.toBe(parentRefs?.slices['02-api']?.sha);
    expect(list?.prs[1]?.base).toBe(`limnos/${parentId}/02-api`);
    expect((await reviews.review(run.id, 'a:1', 'parent'))?.files[0]?.hunks[0]?.lines.filter(line => line.t !== ' ')).toEqual([{ t: '-', text: 'm', o: 1 }, { t: '+', text: 'm2', n: 1 }]);
    expect((await reviews.review(run.id, 'a:2', 'parent'))?.files).toEqual([]);
    // The same replay is the same commit: asking again (or after a restart) gives the same base.
    expect((await new ReviewService(engine, jobs).pr(run.id, 'a:2', 'parent'))?.baseSha).toBe(list?.prs[1]?.baseSha);
    // Against the run base each slice still shows its own work.
    expect((await reviews.list(run.id, 'run'))?.prs.map(pr => pr.files)).toEqual([1, 1, 1]);
  });

  it('refuses the parent base for a run without a parent', async () => {
    await seedRepo(project, { 'app.py': 'print("a")\n' });
    await setUp(new ScriptedExecutor({}));
    const runId = await runDemo();
    expect((await reviews.list(runId))?.base).toEqual({ offered: false, default: 'run', shown: 'run' });
    await expect(reviews.list(runId, 'parent')).rejects.toThrow(/no parent/);
  });
});
