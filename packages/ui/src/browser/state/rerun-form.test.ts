import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../api/ui-api-client';
import type { RerunBody, RerunPreview, StartedRun } from '../../contract/ui-api-contract';
import {
  Debouncer, PATCH_NEEDS_CONTEXT, PREVIEW_DELAY_MS, RerunForm, buildRerunBody, extraContextProblem, initialDraft, pauseChoices, pointOf, rerunCommandLine,
} from './rerun-form';
import type { RerunGateway } from './rerun-form';

function preview(from: string): RerunPreview {
  return {
    parent: 'r1', mode: 'reforge', from, pipeline: { name: 'p', file: 'pipelines/p.yaml', snapshot: true },
    nodes: [], restore: {}, extraContext: [], warnings: [],
  };
}

/** A gateway whose answers the test settles by hand, in any order. */
class FakeGateway implements RerunGateway {
  public readonly asked: { body: RerunBody; files: readonly File[]; settle: (answer: RerunPreview | Error) => void }[] = [];
  public readonly launched: RerunBody[] = [];
  public launchAnswer: StartedRun | Error = { runId: 'r2' };

  public planRerun(_runId: string, body: RerunBody, files: readonly File[]): Promise<RerunPreview> {
    return new Promise((resolve, reject) => {
      this.asked.push({ body, files, settle: answer => (answer instanceof Error ? reject(answer) : resolve(answer)) });
    });
  }

  public rerun(_runId: string, body: RerunBody): Promise<StartedRun> {
    this.launched.push(body);
    return this.launchAnswer instanceof Error ? Promise.reject(this.launchAnswer) : Promise.resolve(this.launchAnswer);
  }
}

describe('rerun-form request building', () => {
  it('builds the body from the draft: snapshot by default, trimmed overrides, empty fields left out', () => {
    expect(buildRerunBody(initialDraft('build:02'))).toEqual({ from: 'build:02', mode: 'reforge', snapshot: true });
    const draft = {
      ...initialDraft('plan', 'patch'), source: 'file' as const, pipelineFile: ' pipelines/next.yaml ',
      inputs: { scope: ' docs/s.md ', other: '  ' }, to: 'report', note: '  revoke per device ',
    };
    expect(buildRerunBody(draft)).toEqual({
      from: 'plan', mode: 'patch', pipeline: 'pipelines/next.yaml', inputs: { scope: 'docs/s.md' }, to: 'report', contextTexts: ['revoke per device'],
    });
    expect(buildRerunBody({ ...initialDraft('plan'), source: 'current' })).toEqual({ from: 'plan', mode: 'reforge' });
    expect(buildRerunBody({ ...initialDraft('plan'), source: 'folder', pipelineDir: ' .limnos/reviews/r/suggested-pipeline ' })).toEqual({ from: 'plan', mode: 'reforge', pipelineDir: '.limnos/reviews/r/suggested-pipeline' });
    expect(buildRerunBody({ ...initialDraft('plan'), source: 'folder' })).toEqual({ from: 'plan', mode: 'reforge' });
  });

  it('writes a folder source as `--pipeline-dir`', () => {
    expect(rerunCommandLine('r', { ...initialDraft('plan'), source: 'folder', pipelineDir: '.limnos/reviews/r/suggested-pipeline' })).toBe('r --from plan --pipeline-dir .limnos/reviews/r/suggested-pipeline');
  });

  it('turns a node path into the point it reruns from', () => {
    expect(pointOf('plan')).toBe('plan');
    expect(pointOf('build/02-auth-api')).toBe('build:02');
    expect(pointOf('build/02-auth-api/implement')).toBe('build:02');
  });

  it('a patch needs a note or a file; a reforge needs nothing', () => {
    expect(extraContextProblem(initialDraft('plan'))).toBeUndefined();
    expect(extraContextProblem(initialDraft('plan', 'patch'))).toBe(PATCH_NEEDS_CONTEXT);
    expect(extraContextProblem({ ...initialDraft('plan', 'patch'), note: '   ' })).toBe(PATCH_NEEDS_CONTEXT);
    expect(extraContextProblem({ ...initialDraft('plan', 'patch'), note: 'x' })).toBeUndefined();
    expect(extraContextProblem({ ...initialDraft('plan', 'patch'), files: [new File(['a'], 'a.md')] })).toBeUndefined();
  });
});

describe('rerun-form pause after', () => {
  const rows = (nodes: [string, 'agent' | 'command' | 'stack', RerunPreview['nodes'][number]['action']][], pauseAfter?: string): RerunPreview => ({
    ...preview('plan'), ...pauseAfter !== undefined ? { pauseAfter } : {}, nodes: nodes.map(([path, kind, action]) => ({ path, kind, action })),
  });

  it('offers only the nodes the preview executes, steps and slices in its order, without the last step (r27)', () => {
    const p = rows([
      ['scope', 'agent', 'reuse'],
      ['plan', 'agent', 'run'],
      ['build', 'stack', 'run'],
      ['build/01-api/implement', 'agent', 'reuse'],
      ['build/02-ui/implement', 'agent', 'patch'],
      ['build/02-ui/test', 'command', 'patch'],
      ['build/03-docs/implement', 'agent', 'fresh'],
      ['report', 'command', 'run'],
      ['ship', 'command', 'skip'],
    ]);
    expect(pauseChoices(p)).toEqual([
      { value: 'plan', label: 'plan' },
      { value: 'build', label: 'build (every slice)' },
      { value: 'build:02', label: 'build:02 · ui' },
      { value: 'build:03', label: 'build:03 · docs' },
    ]);
    expect(pauseChoices(rows([['plan', 'agent', 'run']]))).toEqual([]);
    expect(pauseChoices(rows([['plan', 'agent', 'run'], ['build', 'stack', 'run'], ['report', 'agent', 'run']], 'build:02')).at(-1)).toEqual({ value: 'build:02', label: 'build:02' });
  });

  it('leaves out the last slice when the last executing step is a stack (the final one or the `to` one)', () => {
    const p = rows([
      ['plan', 'agent', 'run'],
      ['build', 'stack', 'run'],
      ['build/01-api/implement', 'agent', 'run'],
      ['build/02-ui/implement', 'agent', 'run'],
      ['build/02-ui/test', 'command', 'run'],
      ['report', 'command', 'skip'],
    ]);
    expect(pauseChoices(p)).toEqual([
      { value: 'plan', label: 'plan' },
      { value: 'build:01', label: 'build:01 · api' },
    ]);
    expect(pauseChoices(rows([['plan', 'agent', 'run'], ['build', 'stack', 'run'], ['build/01-api/implement', 'agent', 'run']]))).toEqual([{ value: 'plan', label: 'plan' }]);
  });

  it('sends pauseAfter and shows `--pause-after`', () => {
    const draft = { ...initialDraft('plan'), pauseAfter: 'build:02' };
    expect(buildRerunBody(draft)).toEqual({ from: 'plan', mode: 'reforge', snapshot: true, pauseAfter: 'build:02' });
    expect(rerunCommandLine('r1', draft)).toBe('r1 --from plan --snapshot --pause-after build:02');
  });

  it('takes its choices from the latest preview and resets a target a new point leaves out, with a hint', async () => {
    vi.useFakeTimers();
    try {
      const gateway = new FakeGateway();
      const form = new RerunForm(gateway, 'r1', initialDraft('plan'));
      expect(form.pauseChoices()).toEqual([]);
      form.refresh();
      gateway.asked[0]?.settle(rows([['plan', 'agent', 'run'], ['build', 'stack', 'run'], ['report', 'agent', 'run']]));
      await vi.runAllTimersAsync();
      expect(form.pauseChoices().map(c => c.value)).toEqual(['plan', 'build']);
      form.set('pauseAfter', 'plan');
      vi.advanceTimersByTime(PREVIEW_DELAY_MS);
      expect(gateway.asked[1]?.body.pauseAfter).toBe('plan');
      gateway.asked[1]?.settle(rows([['plan', 'agent', 'run'], ['build', 'stack', 'run'], ['report', 'agent', 'run']], 'plan'));
      await vi.runAllTimersAsync();
      form.set('from', 'build');
      vi.advanceTimersByTime(PREVIEW_DELAY_MS);
      gateway.asked[2]?.settle(new ApiFailure(422, 'bad', [{ code: 'invalid-value', path: 'pauseAfter', message: 'before the point' }]));
      await vi.runAllTimersAsync();
      expect(form.draft.value.pauseAfter).toBe('');
      expect(form.pauseHint.value).toContain('plan');
      expect(gateway.asked[3]?.body.pauseAfter).toBeUndefined();
      expect(form.errors.value.byField.size).toBe(0);
      gateway.asked[3]?.settle(rows([['plan', 'agent', 'reuse'], ['build', 'stack', 'run'], ['report', 'agent', 'run']]));
      await vi.runAllTimersAsync();
      expect(form.preview.value.kind).toBe('ready');
      expect(form.canLaunch).toBe(true);
      form.set('pauseAfter', 'build');
      expect(form.pauseHint.value).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('rerun-form errors on fields', () => {
  it('puts each 422 error on the longest matching field and keeps the rest general', () => {
    const failure = new ApiFailure(422, 'bad', [
      { code: 'unknown-step', path: 'from', message: 'no step' },
      { code: 'file-not-found', path: 'inputs.scope', message: 'missing' },
      { code: 'file-not-found', path: 'extraContext.files[0]', message: 'gone' },
      { code: 'repo-mismatch', path: 'inputs', message: 'repos differ' },
      { code: 'changed-step', path: 'steps[1]', message: 'changed' },
    ]);
    const { byField, general } = failure.onFields(['from', 'inputs', 'inputs.scope', 'extraContext']);
    expect(byField.get('from')?.map(e => e.message)).toEqual(['no step']);
    expect(byField.get('inputs.scope')?.map(e => e.message)).toEqual(['missing']);
    expect(byField.get('inputs')?.map(e => e.message)).toEqual(['repos differ']);
    expect(byField.get('extraContext')?.map(e => e.message)).toEqual(['gone']);
    expect(general).toEqual(['steps[1]: changed']);
    expect(new ApiFailure(500, 'boom').onFields(['from']).general).toEqual(['boom']);
  });
});

describe('rerun-form preview', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces: a burst of changes asks planRerun once, with the last request', () => {
    const gateway = new FakeGateway();
    const form = new RerunForm(gateway, 'r1', initialDraft('plan'), ['scope']);
    form.setInput('scope', 'd');
    form.setInput('scope', 'docs');
    form.set('to', 'report');
    vi.advanceTimersByTime(PREVIEW_DELAY_MS - 1);
    expect(gateway.asked).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(gateway.asked.map(a => a.body)).toEqual([{ from: 'plan', mode: 'reforge', snapshot: true, inputs: { scope: 'docs' }, to: 'report' }]);
    expect(form.preview.value.kind).toBe('loading');
  });

  it('drops a stale answer: only the latest request sets the preview', async () => {
    const gateway = new FakeGateway();
    const form = new RerunForm(gateway, 'r1', initialDraft('plan'));
    form.refresh();
    form.set('from', 'build:02');
    vi.advanceTimersByTime(PREVIEW_DELAY_MS);
    expect(gateway.asked).toHaveLength(2);
    gateway.asked[1]?.settle(preview('build:02'));
    await vi.runAllTimersAsync();
    gateway.asked[0]?.settle(preview('plan'));
    await vi.runAllTimersAsync();
    const state = form.preview.value;
    expect(state.kind === 'ready' ? state.preview.from : state.kind).toBe('build:02');
  });

  it('keeps Launch disabled until the preview answers the form as it is now', async () => {
    const gateway = new FakeGateway();
    const form = new RerunForm(gateway, 'r1', initialDraft('plan'));
    expect(form.canLaunch).toBe(false);
    form.refresh();
    gateway.asked[0]?.settle(preview('plan'));
    await vi.runAllTimersAsync();
    expect(form.canLaunch).toBe(true);
    form.set('from', 'build:02');
    expect(form.canLaunch).toBe(false);
    vi.advanceTimersByTime(PREVIEW_DELAY_MS);
    expect(form.preview.value.kind).toBe('loading');
    expect(form.canLaunch).toBe(false);
    gateway.asked[1]?.settle(preview('build:02'));
    await vi.runAllTimersAsync();
    expect(form.canLaunch).toBe(true);
  });

  it('lets a patch without extra context be pressed, so the user learns why', () => {
    const form = new RerunForm(new FakeGateway(), 'r1', initialDraft('plan', 'patch'));
    expect(form.canLaunch).toBe(true);
  });

  it('shows 422s of the preview on their fields', async () => {
    const gateway = new FakeGateway();
    const form = new RerunForm(gateway, 'r1', initialDraft('plan'));
    form.refresh();
    gateway.asked[0]?.settle(new ApiFailure(422, 'bad', [{ code: 'invalid-value', path: 'to', message: 'before the point' }]));
    await vi.runAllTimersAsync();
    expect(form.preview.value.kind).toBe('invalid');
    expect(form.errors.value.byField.get('to')?.[0]?.message).toBe('before the point');
  });

  it('does not ask for a patch preview without extra context, and refuses to launch it', async () => {
    const gateway = new FakeGateway();
    const form = new RerunForm(gateway, 'r1', initialDraft('plan', 'patch'));
    form.refresh();
    expect(gateway.asked).toHaveLength(0);
    expect(form.preview.value.kind).toBe('waiting');
    expect(await form.launch()).toBeUndefined();
    expect(gateway.launched).toHaveLength(0);
    expect(form.contextProblem).toBe(PATCH_NEEDS_CONTEXT);
    expect(form.errors.value.byField.get('extraContext')?.[0]?.message).toBe(PATCH_NEEDS_CONTEXT);
    form.set('note', 'sessions must be revocable');
    expect(form.contextProblem).toBeUndefined();
    vi.advanceTimersByTime(PREVIEW_DELAY_MS);
    expect(gateway.asked[0]?.body).toMatchObject({ mode: 'patch', contextTexts: ['sessions must be revocable'] });
  });

  it('launches with the request and its files, and returns the new run id or the errors', async () => {
    const gateway = new FakeGateway();
    const form = new RerunForm(gateway, 'r1', initialDraft('build:02', 'patch'));
    const file = new File(['x'], 'notes.md');
    form.addFiles([file]);
    expect(await form.launch()).toBe('r2');
    expect(gateway.launched[0]).toEqual({ from: 'build:02', mode: 'patch', snapshot: true });
    gateway.launchAnswer = new ApiFailure(422, 'bad', [{ code: 'file-not-found', path: 'extraContext.files[0]', message: 'gone' }]);
    expect(await form.launch()).toBeUndefined();
    expect(form.errors.value.byField.get('extraContext')?.[0]?.message).toBe('gone');
    expect(form.launching.value).toBe(false);
  });

  it('a Debouncer runs only the last call, and cancel stops it', () => {
    const debouncer = new Debouncer(100);
    const calls: number[] = [];
    debouncer.schedule(() => calls.push(1));
    debouncer.schedule(() => calls.push(2));
    vi.advanceTimersByTime(100);
    debouncer.schedule(() => calls.push(3));
    debouncer.cancel();
    vi.advanceTimersByTime(100);
    expect(calls).toEqual([2]);
  });
});
