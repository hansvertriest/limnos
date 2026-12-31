import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeView, RunFixes, SubjectRef, RerunBody, RerunPreview, StartedRun } from '../../contract/ui-api-contract';
import { FixNoteHandoff, FixRerun, PATCH_NEEDS_FRESH_RUN, defaultPoint, pointChoices, rerunGate } from './fix-rerun';
import type { FixRerunGateway } from './fix-rerun';
import { PREVIEW_DELAY_MS, initialDraft, rerunCommandLine } from './rerun-form';
import { reviewFix } from './review-fixtures.test-support';

function node(path: string, overrides: Partial<NodeView> = {}): NodeView {
  return { path, label: path, kind: 'agent', status: 'succeeded', order: 0, outputs: {}, commits: {}, ...overrides };
}

const NODES = [
  node('scope'),
  node('slice'),
  node('build', { kind: 'stack' }),
  node('build/01-entity/implement'),
  node('build/01-entity/verify', { kind: 'command' }),
  node('build/02-api/implement'),
  node('build/02-api/verify', { kind: 'command' }),
  node('report'),
];

const step = (path: string) => ({ path, label: path });

const BACKEND: SubjectRef = { kind: 'pr', pr: 'backend' };
const PLAN_STEP: SubjectRef = { kind: 'step', path: 'slice' };

const MARKDOWN: RunFixes = {
  runId: 'r1',
  markdown: '# Fixes: run r1\n\n## Repo backend\n',
  file: '/p/.limnos/reviews/r1/run-fixes.md',
  prs: [
    { pr: 'backend', repo: 'backend', title: 'backend', fixes: [reviewFix('f1', { steps: [step('build/02-api/implement')] })], done: true, started: true },
    { pr: 'frontend', repo: 'frontend', title: 'frontend', fixes: [reviewFix('f1', { steps: [step('build/01-entity/implement')] })], done: false, started: true },
  ],
  steps: [],
};

class FakeGateway implements FixRerunGateway {
  public readonly asked: RerunBody[] = [];
  public readonly launched: RerunBody[] = [];

  public planRerun(_runId: string, body: RerunBody): Promise<RerunPreview> {
    this.asked.push(body);
    return Promise.resolve({
      parent: 'r1', mode: body.mode ?? 'reforge', from: body.from, pipeline: { name: 'p', file: 'p.yaml', snapshot: true },
      nodes: [], restore: {}, extraContext: [], warnings: [],
    });
  }

  public rerun(_runId: string, body: RerunBody): Promise<StartedRun> {
    this.launched.push(body);
    return Promise.resolve({ runId: 'r2' });
  }

  public getRunFixes(): Promise<RunFixes> {
    return Promise.resolve(MARKDOWN);
  }
}

describe('fix-rerun gate', () => {
  it('is off while the run runs, shows the fix list until the review is done, and opens with at least one fix', () => {
    expect(rerunGate({ status: 'running', done: true, fixes: 2 })).toBe('running');
    expect(rerunGate({ status: undefined, done: true, fixes: 2 })).toBe('running');
    expect(rerunGate({ status: 'succeeded', done: false, fixes: 2 })).toBe('unfinished');
    expect(rerunGate({ status: 'succeeded', done: false, fixes: 0 })).toBe('unfinished');
    expect(rerunGate({ status: 'succeeded', done: true, fixes: 0 })).toBe('empty');
    expect(rerunGate({ status: 'succeeded', done: true, fixes: 1 })).toBe('ready');
    expect(rerunGate({ status: 'failed', done: true, fixes: 1 })).toBe('ready');
  });
});

describe('fix-rerun point', () => {
  it('starts at the earliest node any fix points at, in run order, as the point it reruns from', () => {
    const fixes = [
      reviewFix('f1', { steps: [step('build/02-api/implement')] }),
      reviewFix('f2', { steps: [step('report'), step('build/01-entity/implement')] }),
    ];
    expect(defaultPoint(NODES, fixes, 'succeeded')).toBe('build:01');
    expect(defaultPoint(NODES, [reviewFix('f1', { steps: [step('scope')] })], 'succeeded')).toBe('scope');
  });

  it('counts the failed node when the run failed, whichever is earlier', () => {
    const failed = NODES.map(n => (n.path === 'build' || n.path === 'build/02-api/verify' ? { ...n, status: 'failed' as const } : n));
    const fixes = [reviewFix('f1', { steps: [step('report')] })];
    expect(defaultPoint(failed, fixes, 'failed')).toBe('build:02');
    expect(defaultPoint(failed, [reviewFix('f1', { steps: [step('build/01-entity/implement')] })], 'failed')).toBe('build:01');
    expect(defaultPoint(failed, fixes, 'succeeded')).toBe('report');
  });

  it('starts a paused run at the node it paused before, unless a fix points earlier', () => {
    const late = [reviewFix('f1', { steps: [step('report')] })];
    const early = [reviewFix('f1', { steps: [step('build/01-entity/implement')] })];
    expect(defaultPoint(NODES, late, 'paused', 'build/02-api/implement')).toBe('build:02');
    expect(defaultPoint(NODES, early, 'paused', 'build/02-api/implement')).toBe('build:01');
    expect(defaultPoint(NODES, [], 'paused', 'report')).toBe('report');
    expect(defaultPoint(NODES, [reviewFix('f1', { kind: 'pipeline', steps: [step('slice')] })], 'paused', 'report')).toBe('slice');
    expect(defaultPoint(NODES, late, 'succeeded', 'build/02-api/implement')).toBe('report');
    expect(defaultPoint([], [], 'paused', 'report')).toBe('report');
  });

  it('has no default when no fix knows its step', () => {
    expect(defaultPoint(NODES, [reviewFix('f1', { steps: [] })], 'succeeded')).toBeUndefined();
  });

  it('offers steps and slices once each, in run order', () => {
    expect(pointChoices(NODES).map(c => c.point)).toEqual(['scope', 'slice', 'build', 'build:01', 'build:02', 'report']);
    expect(pointChoices(NODES)[3]?.label).toBe('build:01 · entity');
  });
});

describe('fix-rerun point with pipeline fixes', () => {
  it('counts the step a pipeline fix concerns, a stack as its first node', () => {
    const fixes = [reviewFix('f1', { steps: [step('build/02-api/implement')] })];
    const pipelineFix = (path: string) => reviewFix('f2', { kind: 'pipeline', steps: [step(path)] });
    expect(defaultPoint(NODES, [...fixes, pipelineFix('slice')], 'succeeded')).toBe('slice');
    expect(defaultPoint(NODES, [...fixes, pipelineFix('report')], 'succeeded')).toBe('build:02');
    expect(defaultPoint(NODES, [pipelineFix('build')], 'succeeded')).toBe('build');
  });

  it('starts at the node that wrote an output a step fix points at', () => {
    const outputFix = reviewFix('f1', { pr: '', repo: '', output: 'plan', steps: [step('build/01-entity/implement')] });
    expect(defaultPoint(NODES, [outputFix, reviewFix('f2', { steps: [step('report')] })], 'succeeded')).toBe('build:01');
  });
});

const SUGGESTED = { dir: '.limnos/reviews/r1/suggested-pipeline', fixes: 1, steps: ['slice'], diff: '--- a/pipeline.yaml\n+++ b/pipeline.yaml\n@@ -1 +1 @@\n-a\n+b\n' };

function pipelineGateway(error?: string): FakeGateway {
  const gateway = new FakeGateway();
  // The pipeline fix concerns `slice`: the server tied it to that step.
  const pipelineFix = reviewFix('f2', { kind: 'pipeline', steps: [step('slice')] });
  const prs = MARKDOWN.prs.map((r, i) => (i === 0 ? { ...r, fixes: [...r.fixes, pipelineFix] } : r));
  gateway.getRunFixes = () => Promise.resolve({ ...MARKDOWN, prs, suggestedPipeline: { ...SUGGESTED, ...error !== undefined ? { error } : {} } });
  return gateway;
}

describe('fix-rerun panel with a pipeline change', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is Reforge only: Reforge is chosen, Patch refused with the reason, and the rerun runs with the suggested pipeline', async () => {
    const gateway = pipelineGateway();
    const panel = new FixRerun(gateway, 'r1', BACKEND, 'build:02', undefined, all => defaultPoint(NODES, all, 'succeeded'));
    expect(panel.patchBlocked).toBeUndefined();
    await panel.load();
    expect(panel.suggestedPipeline).toEqual(SUGGESTED);
    expect(panel.patchBlocked).toBe(PATCH_NEEDS_FRESH_RUN);
    expect(panel.point.value).toBe('slice');
    expect(panel.mode.value).toBe('reforge');
    panel.chooseMode('patch');
    expect(panel.mode.value).toBe('reforge');
    await vi.runAllTimersAsync();
    const body = { from: 'slice', mode: 'reforge', pipelineDir: SUGGESTED.dir, contextTexts: [MARKDOWN.markdown.trim()] };
    expect(gateway.asked.at(-1)).toEqual(body);
    expect(panel.commandLine).toBe(`r1 --from slice --pipeline-dir ${SUGGESTED.dir} --context-file /p/.limnos/reviews/r1/run-fixes.md`);
    expect(panel.canLaunch).toBe(true);
    expect(await panel.launch()).toBe('r2');
    expect(gateway.launched).toEqual([body]);
  });

  it('moves a form made before the fixes loaded onto the suggested pipeline', async () => {
    const gateway = pipelineGateway();
    const panel = new FixRerun(gateway, 'r1', BACKEND, 'build:01');
    panel.chooseMode('patch');
    await panel.load();
    await vi.runAllTimersAsync();
    expect(panel.mode.value).toBe('reforge');
    expect(gateway.asked.at(-1)).toMatchObject({ mode: 'reforge', pipelineDir: SUGGESTED.dir });
    expect(gateway.asked.at(-1)?.snapshot).toBeUndefined();
  });

  it('blocks launch while the suggested pipeline could not be built', async () => {
    const panel = new FixRerun(pipelineGateway('fix f1 of backend (p) no longer applies: hunk 1'), 'r1', BACKEND, 'build:01');
    await panel.load();
    await vi.runAllTimersAsync();
    expect(panel.mode.value).toBe('reforge');
    expect(panel.canLaunch).toBe(false);
    expect(await panel.launch()).toBeUndefined();
  });

  it('changes nothing without a pipeline fix: no mode chosen, Patch allowed, the snapshot', async () => {
    const panel = new FixRerun(new FakeGateway(), 'r1', BACKEND, 'build:01');
    await panel.load();
    expect(panel.suggestedPipeline).toBeUndefined();
    expect(panel.patchBlocked).toBeUndefined();
    expect(panel.mode.value).toBeNull();
    panel.chooseMode('patch');
    expect(panel.mode.value).toBe('patch');
    expect(panel.form.value?.draft.value.source).toBe('snapshot');
  });
});

describe('fix-rerun panel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('needs a mode: no preview and no launch until Reforge or Patch is picked', async () => {
    const gateway = new FakeGateway();
    const panel = new FixRerun(gateway, 'r1', BACKEND, 'build:01');
    await panel.load();
    expect(panel.note.value).toBe(MARKDOWN.markdown);
    expect(panel.mode.value).toBeNull();
    expect(panel.form.value).toBeNull();
    expect(panel.canLaunch).toBe(false);
    expect(await panel.launch()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(PREVIEW_DELAY_MS * 2);
    expect(gateway.asked).toEqual([]);
    expect(gateway.launched).toEqual([]);

    panel.chooseMode('patch');
    await vi.runAllTimersAsync();
    expect(gateway.asked.at(-1)).toEqual({ from: 'build:01', mode: 'patch', snapshot: true, contextTexts: [MARKDOWN.markdown.trim()] });
    expect(panel.canLaunch).toBe(true);
    expect(await panel.launch()).toBe('r2');
    expect(gateway.launched).toEqual([{ from: 'build:01', mode: 'patch', snapshot: true, contextTexts: [MARKDOWN.markdown.trim()] }]);
  });

  it('keeps the point, the mode and an edited note when the fix lists are read again', async () => {
    const gateway = new FakeGateway();
    const panel = new FixRerun(gateway, 'r1', BACKEND, 'build:02', undefined, all => defaultPoint(NODES, all, 'succeeded'));
    await panel.load();
    panel.setPoint('report');
    panel.chooseMode('patch');
    panel.setNote('only the first fix');
    await panel.load();
    expect([panel.point.value, panel.mode.value, panel.note.value]).toEqual(['report', 'patch', 'only the first fix']);
    expect(panel.form.value?.draft.value).toMatchObject({ from: 'report', mode: 'patch', note: 'only the first fix' });
  });

  it('takes the new fix lists into a note nobody edited, and drops a suggested pipeline that is gone', async () => {
    const gateway = new FakeGateway();
    gateway.getRunFixes = () => Promise.resolve({ ...MARKDOWN, suggestedPipeline: SUGGESTED });
    const panel = new FixRerun(gateway, 'r1', BACKEND, 'build:01');
    await panel.load();
    expect(panel.form.value?.draft.value.source).toBe('folder');
    gateway.getRunFixes = () => Promise.resolve({ ...MARKDOWN, markdown: '# One more fix' });
    await panel.load();
    expect(panel.note.value).toBe('# One more fix');
    expect(panel.form.value?.draft.value.source).toBe('snapshot');
  });

  it('takes every PR\'s fixes: the point is the earliest step of all of them, and it says which reviews are unfinished', async () => {
    const panel = new FixRerun(new FakeGateway(), 'r1', BACKEND, 'build:02', undefined, all => defaultPoint(NODES, all, 'succeeded'));
    await panel.load();
    expect(panel.allFixes).toHaveLength(2);
    expect(panel.suggested).toBe('build:01');
    expect(panel.point.value).toBe('build:01');
    expect(panel.unfinished.map(r => r.name)).toEqual(['frontend']);
    const picked = new FixRerun(new FakeGateway(), 'r1', BACKEND, 'build:02', undefined, all => defaultPoint(NODES, all, 'succeeded'));
    picked.setPoint('report');
    await picked.load();
    expect(picked.point.value).toBe('report');
  });

  it('computes the earliest step across the PRs of one stacked repo, not only the PR shown', async () => {
    const gateway = new FakeGateway();
    gateway.getRunFixes = () => Promise.resolve({
      ...MARKDOWN,
      prs: [
        { pr: 'app:1', repo: 'app', title: 'app · 1. Entity', fixes: [reviewFix('f1', { steps: [step('build/01-entity/implement')] })], done: false, started: true },
        { pr: 'app:2', repo: 'app', title: 'app · 2. API', fixes: [reviewFix('f1', { steps: [step('build/02-api/implement')] })], done: true, started: true },
      ],
    });
    // Opened from PR 2, whose own fixes start at slice 02.
    const panel = new FixRerun(gateway, 'r1', { kind: 'pr', pr: 'app:2' }, 'build:02', undefined, all => defaultPoint(NODES, all, 'succeeded'));
    await panel.load();
    expect(panel.allFixes).toHaveLength(2);
    expect(panel.suggested).toBe('build:01');
    expect(panel.point.value).toBe('build:01');
    expect(panel.unfinished.map(r => r.name)).toEqual(['app · 1. Entity']);
  });

  it('carries a point and note chosen before the mode, and follows later changes', async () => {
    const gateway = new FakeGateway();
    const panel = new FixRerun(gateway, 'r1', BACKEND, 'build:01');
    await panel.load();
    panel.setPoint('scope');
    panel.setNote('only f1');
    panel.chooseMode('reforge');
    await vi.runAllTimersAsync();
    expect(gateway.asked.at(-1)).toMatchObject({ from: 'scope', mode: 'reforge', contextTexts: ['only f1'] });
    panel.setPoint('build:02');
    panel.chooseMode('patch');
    await vi.runAllTimersAsync();
    expect(gateway.asked.at(-1)).toMatchObject({ from: 'build:02', mode: 'patch', contextTexts: ['only f1'] });
  });

  it('shows the command line with the fixes.md file while unedited, the text once edited', async () => {
    const panel = new FixRerun(new FakeGateway(), 'r1', BACKEND, 'build:01');
    await panel.load();
    expect(panel.commandLine).toBe('r1 --from build:01 [--patch] --snapshot --context-file /p/.limnos/reviews/r1/run-fixes.md');
    panel.chooseMode('patch');
    expect(panel.commandLine).toBe('r1 --from build:01 --patch --snapshot --context-file /p/.limnos/reviews/r1/run-fixes.md');
    panel.setNote('Round once');
    expect(panel.commandLine).toBe('r1 --from build:01 --patch --snapshot --context-text "Round once"');
    panel.dispose();
  });

  it('adds --pause-after to the command line once a target is chosen, and drops it for "don\'t pause"', async () => {
    const panel = new FixRerun(new FakeGateway(), 'r1', BACKEND, 'build:01');
    await panel.load();
    panel.chooseMode('reforge');
    panel.form.value?.set('pauseAfter', 'build:02');
    expect(panel.commandLine).toBe('r1 --from build:01 --snapshot --context-file /p/.limnos/reviews/r1/run-fixes.md --pause-after build:02');
    panel.form.value?.set('pauseAfter', '');
    expect(panel.commandLine).not.toContain('--pause-after');
    panel.dispose();
  });

  it('hands an edited note to the full form once, and nothing while unedited', async () => {
    const handoff = new FixNoteHandoff();
    const panel = new FixRerun(new FakeGateway(), 'r1', BACKEND, 'build:01');
    await panel.load();
    expect(panel.handOff(handoff)).toBe(false);
    panel.setNote('edited');
    expect(panel.handOff(handoff)).toBe(true);
    expect(handoff.take('r1', 'backend')).toBe('edited');
    expect(handoff.take('r1', 'backend')).toBeUndefined();
  });

  it('keeps Launch off when the fix list could not be loaded', async () => {
    const gateway = new FakeGateway();
    gateway.getRunFixes = () => Promise.reject(new Error('gone'));
    const panel = new FixRerun(gateway, 'r1', BACKEND, 'build:01');
    await panel.load();
    expect(panel.fixes.value).toEqual({ kind: 'error', message: 'gone' });
    panel.setNote('typed');
    panel.chooseMode('reforge');
    await vi.runAllTimersAsync();
    expect(panel.canLaunch).toBe(false);
  });
});

const STEP_FIXES: RunFixes = {
  ...MARKDOWN,
  markdown: '# Fixes: run r1\n\n## Step slice\n\n- f3\n\n## Step build:01/implement\n\n## Repo backend\n',
  steps: [
    { path: 'slice', label: 'slice', fixes: [reviewFix('f3', { pr: '', repo: '', output: 'slices', steps: [step('slice')] })], done: true, started: true },
    { path: 'build/01-entity/implement', label: 'build:01/implement', fixes: [], done: false, started: true },
    { path: 'report', label: 'report', fixes: [], done: false, started: false },
  ],
};

describe('fix-rerun from a step review', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('gates a step subject as it gates a PR: ended run, this step\'s review done, a fix anywhere in the run', () => {
    // The step shown has no fix of its own; the run's count holds the PRs' and the other steps'.
    expect(rerunGate({ status: 'succeeded', done: false, fixes: 3 })).toBe('unfinished');
    expect(rerunGate({ status: 'paused', done: true, fixes: 3 })).toBe('ready');
    expect(rerunGate({ status: 'succeeded', done: true, fixes: 0 })).toBe('empty');
  });

  it('starts at the step a step fix names, earlier than every PR fix', async () => {
    const gateway = new FakeGateway();
    gateway.getRunFixes = () => Promise.resolve(STEP_FIXES);
    const panel = new FixRerun(gateway, 'r1', PLAN_STEP, 'build:02', undefined, all => defaultPoint(NODES, all, 'succeeded'));
    await panel.load();
    expect(panel.allFixes.map(f => f.id)).toEqual(['f3', 'f1', 'f1']);
    expect(panel.suggested).toBe('slice');
    expect(panel.point.value).toBe('slice');
  });

  it('takes the note with a section per step, then per PR, and hands it off under the step\'s key', async () => {
    const gateway = new FakeGateway();
    gateway.getRunFixes = () => Promise.resolve(STEP_FIXES);
    const panel = new FixRerun(gateway, 'r1', PLAN_STEP, 'slice');
    await panel.load();
    expect(panel.note.value).toBe(STEP_FIXES.markdown);
    expect(panel.note.value.indexOf('## Step slice')).toBeLessThan(panel.note.value.indexOf('## Repo backend'));
    panel.chooseMode('reforge');
    await vi.runAllTimersAsync();
    expect(gateway.asked.at(-1)).toMatchObject({ from: 'slice', contextTexts: [STEP_FIXES.markdown.trim()] });
    expect(await panel.launch()).toBe('r2');
    expect(panel.subjectKey).toBe('~steps/slice');
    const handoff = new FixNoteHandoff();
    panel.setNote('edited');
    panel.handOff(handoff);
    expect(handoff.take('r1', '~steps/slice')).toBe('edited');
  });

  it('names the step and PR reviews started but not finished, not a step never opened', async () => {
    const gateway = new FakeGateway();
    gateway.getRunFixes = () => Promise.resolve(STEP_FIXES);
    const panel = new FixRerun(gateway, 'r1', PLAN_STEP, 'slice');
    await panel.load();
    expect(panel.unfinished).toEqual([
      { kind: 'step', key: '~steps/build/01-entity/implement', name: 'build:01/implement' },
      { kind: 'pr', key: 'frontend', name: 'frontend' },
    ]);
  });

  it('is Reforge only with a pipeline fix logged on a step, with the suggested pipeline', async () => {
    const gateway = new FakeGateway();
    const pipelineFix = reviewFix('f4', { pr: '', repo: '', kind: 'pipeline', steps: [step('scope')] });
    const steps = STEP_FIXES.steps.map((s, i) => (i === 0 ? { ...s, fixes: [...s.fixes, pipelineFix] } : s));
    gateway.getRunFixes = () => Promise.resolve({ ...STEP_FIXES, steps, suggestedPipeline: SUGGESTED });
    const panel = new FixRerun(gateway, 'r1', PLAN_STEP, 'slice', undefined, all => defaultPoint(NODES, all, 'succeeded'));
    await panel.load();
    expect(panel.patchBlocked).toBe(PATCH_NEEDS_FRESH_RUN);
    expect(panel.mode.value).toBe('reforge');
    expect(panel.point.value).toBe('scope');
    panel.chooseMode('patch');
    expect(panel.mode.value).toBe('reforge');
    await vi.runAllTimersAsync();
    expect(await panel.launch()).toBe('r2');
    expect(gateway.launched.at(-1)).toMatchObject({ from: 'scope', mode: 'reforge', pipelineDir: SUGGESTED.dir });
  });
});

describe('rerun command line', () => {
  it('quotes a context file path only when it needs it', () => {
    expect(rerunCommandLine('r1', initialDraft('plan'), "/a b/it's.md")).toBe("r1 --from plan --snapshot --context-file '/a b/it'\\''s.md'");
  });
});
