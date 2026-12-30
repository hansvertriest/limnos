import { describe, expect, it } from 'vitest';
import { ApiFailure } from '../api/ui-api-client';
import type { PipelineEntry, RepoBranches, StartRunBody, StartedRun } from '../../contract/ui-api-contract';
import { BRANCH_LIST_DELAY_MS, NewRunForm, buildStartRunBody, missingInputs, pauseChoices, runBranchesLast } from './new-run-form';
import type { FormTimer } from './new-run-form';

const noBranches = (): Promise<RepoBranches> => Promise.reject(new Error('not listed'));

/** A timer the test fires by hand. */
class ManualTimer implements FormTimer {
  private next = 0;
  public readonly due = new Map<number, { callback: () => void; ms: number }>();
  public set(callback: () => void, ms: number): unknown {
    this.next += 1;
    this.due.set(this.next, { callback, ms });
    return this.next;
  }
  public clear(handle: unknown): void {
    this.due.delete(handle as number);
  }
  public fire(): void {
    const all = [...this.due.values()];
    this.due.clear();
    all.forEach(entry => entry.callback());
  }
}

/** A startRun stub that keeps every body it is sent. */
function recorder(sent: StartRunBody[]): (body: StartRunBody) => Promise<StartedRun> {
  return body => {
    sent.push(body);
    return Promise.resolve({ runId: 'r1' });
  };
}

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

const entry: PipelineEntry = {
  path: 'pipelines/feature.yaml', valid: true, name: 'feature', errors: [],
  inputs: [
    { name: 'scope', type: 'file', required: true },
    { name: 'note', type: 'text', required: true, default: 'hi' },
    { name: 'style', type: 'text', required: false },
    { name: 'backend', type: 'git', base: 'main', context: [] },
  ],
  steps: [{ id: 'plan', kind: 'agent' }, { id: 'build', kind: 'stack' }],
};

describe('new-run-form', () => {
  it('builds the request: git inputs as repos, empty values left out so defaults apply, optional to', () => {
    expect(buildStartRunBody(entry, { scope: ' docs/s.md ', style: '', backend: '../be' }, '')).toEqual({
      pipeline: 'pipelines/feature.yaml', inputs: { scope: 'docs/s.md' }, repos: { backend: '../be' },
    });
    expect(buildStartRunBody(entry, {}, 'plan')).toEqual({ pipeline: 'pipelines/feature.yaml', to: 'plan' });
  });

  it('requires inputs that have no value and no default (a repo is always required unless it has one)', () => {
    expect(missingInputs(entry, {}).map(input => input.name)).toEqual(['scope', 'backend']);
    expect(missingInputs(entry, { scope: 'a', backend: ' ' }).map(input => input.name)).toEqual(['backend']);
  });

  it('starts the run, and puts the server\'s 422s on the input and repo fields', async () => {
    const sent: StartRunBody[] = [];
    let answer: StartedRun | Error = new ApiFailure(422, 'bad', [
      { code: 'not-a-repo', path: 'repos.backend', message: 'not a git repository' },
      { code: 'file-not-found', path: 'inputs.scope', message: 'no such file' },
      { code: 'invalid-value', path: '', message: 'something else' },
    ]);
    const form = new NewRunForm({
      startRun: body => {
        sent.push(body);
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
      listBranches: noBranches,
    });
    form.select(entry);
    expect(await form.start()).toBeUndefined();
    expect(sent).toHaveLength(0);
    form.setValue('scope', 'docs/s.md');
    form.setValue('backend', 'nope');
    expect(await form.start()).toBeUndefined();
    expect(form.errors.value.byField.get('repos.backend')?.[0]?.message).toBe('not a git repository');
    expect(form.errors.value.byField.get('inputs.scope')?.[0]?.message).toBe('no such file');
    expect(form.errors.value.general).toEqual(['something else']);
    answer = { runId: 'r9' };
    expect(await form.start()).toBe('r9');
    expect(form.errors.value.byField.size).toBe(0);
  });

  it('keeps the values of inputs the next pipeline also declares', () => {
    const form = new NewRunForm({ startRun: () => Promise.resolve({ runId: 'x' }), listBranches: noBranches });
    form.select(entry);
    form.setValue('scope', 'a.md');
    form.setValue('backend', '../be');
    form.setTo('plan');
    form.select({ ...entry, path: 'pipelines/other.yaml', inputs: [{ name: 'scope', type: 'file', required: true }] });
    expect(form.values.value).toEqual({ scope: 'a.md' });
    expect(form.to.value).toBe('');
  });

  it('offers the top-level steps before the stop step as Pause after choices, a stack as a whole', () => {
    const three: PipelineEntry = { ...entry, steps: [{ id: 'plan', kind: 'agent' }, { id: 'build', kind: 'stack' }, { id: 'report', kind: 'command' }] };
    expect(pauseChoices(three, '').map(step => step.id)).toEqual(['plan', 'build']);
    expect(pauseChoices(three, 'build').map(step => step.id)).toEqual(['plan']);
    expect(pauseChoices(three, 'plan')).toEqual([]);
    expect(buildStartRunBody(three, {}, '', 'build')).toEqual({ pipeline: 'pipelines/feature.yaml', pauseAfter: 'build' });
  });

  it('sends pauseAfter, resets it with a hint when `to` leaves it out, and puts its 422 on the field', async () => {
    const three: PipelineEntry = { ...entry, inputs: [], steps: [{ id: 'plan', kind: 'agent' }, { id: 'build', kind: 'stack' }, { id: 'report', kind: 'command' }] };
    const sent: StartRunBody[] = [];
    let refuse = true;
    const form = new NewRunForm({
      startRun: body => {
        sent.push(body);
        return refuse ? Promise.reject(new ApiFailure(422, 'bad', [{ code: 'invalid-value', path: 'pauseAfter', message: 'no' }])) : Promise.resolve({ runId: 'r1' });
      },
      listBranches: noBranches,
    });
    form.select(three);
    expect(form.pauseAfter.value).toBe('');
    form.setPauseAfter('build');
    form.setTo('report');
    expect(form.pauseAfter.value).toBe('build');
    expect(form.pauseHint.value).toBeUndefined();
    expect(await form.start()).toBeUndefined();
    expect(form.errors.value.byField.get('pauseAfter')?.[0]?.message).toBe('no');
    refuse = false;
    expect(await form.start()).toBe('r1');
    expect(sent.at(-1)).toEqual({ pipeline: 'pipelines/feature.yaml', to: 'report', pauseAfter: 'build' });
    form.setTo('build');
    expect(form.pauseAfter.value).toBe('');
    expect(form.pauseHint.value).toContain('build');
    form.setPauseAfter('plan');
    expect(form.pauseHint.value).toBeUndefined();
    form.select({ ...three, path: 'pipelines/other.yaml' });
    expect(form.pauseAfter.value).toBe('');
  });

  describe('base', () => {
    const withDefault: PipelineEntry = { ...entry, inputs: [{ name: 'backend', type: 'git', base: 'main', context: [], default: '../be' }] };
    const branches = (path: string): RepoBranches => ({ path, current: 'main', local: ['main', `${path}-local`], remote: [`origin/${path}`] });

    it('starts at the pipeline\'s base, and is not sent while unchanged', async () => {
      const sent: StartRunBody[] = [];
      const form = new NewRunForm({ startRun: recorder(sent), listBranches: noBranches });
      form.select(withDefault);
      expect(form.baseOf('backend')).toBe('main');
      await form.start();
      expect(sent.at(-1)).toEqual({ pipeline: 'pipelines/feature.yaml' });
      form.setBase('backend', ' ');
      await form.start();
      expect(sent.at(-1)).toEqual({ pipeline: 'pipelines/feature.yaml' });
    });

    it('sends a changed base as an override', async () => {
      const sent: StartRunBody[] = [];
      const form = new NewRunForm({ startRun: recorder(sent), listBranches: noBranches });
      form.select(withDefault);
      form.setBase('backend', 'feature-x');
      expect(form.baseOf('backend')).toBe('feature-x');
      await form.start();
      expect(sent.at(-1)).toEqual({ pipeline: 'pipelines/feature.yaml', bases: { backend: 'feature-x' } });
    });

    it('lists the default path\'s branches on select, and the typed path\'s after a pause in typing', async () => {
      const asked: string[] = [];
      const timer = new ManualTimer();
      const listBranches = (path: string): Promise<RepoBranches> => {
        asked.push(path);
        return Promise.resolve(branches(path));
      };
      const form = new NewRunForm({ startRun: () => Promise.resolve({ runId: 'r' }), listBranches }, timer);
      form.select(withDefault);
      await flush();
      expect(asked).toEqual(['../be']);
      expect(form.branchChoices('backend')).toEqual({ local: ['main', '../be-local'], remote: ['origin/../be'] });
      form.setValue('backend', '../o');
      form.setValue('backend', '../other');
      expect(asked).toEqual(['../be']);
      expect([...timer.due.values()].map(d => d.ms)).toEqual([BRANCH_LIST_DELAY_MS]);
      timer.fire();
      await flush();
      expect(asked).toEqual(['../be', '../other']);
      expect(form.branchChoices('backend')?.remote).toEqual(['origin/../other']);
    });

    it('drops an answer for a path that is no longer current', async () => {
      const answers = new Map<string, (b: RepoBranches) => void>();
      const timer = new ManualTimer();
      const form = new NewRunForm({
        startRun: () => Promise.resolve({ runId: 'r' }),
        listBranches: path => new Promise(resolve => answers.set(path, resolve)),
      }, timer);
      form.select(withDefault);
      form.setValue('backend', '../new');
      timer.fire();
      answers.get('../be')?.(branches('../be'));
      await flush();
      expect(form.branchChoices('backend')).toBeUndefined();
      answers.get('../new')?.(branches('../new'));
      await flush();
      expect(form.branchChoices('backend')?.local).toEqual(['main', '../new-local']);
    });

    it('suggests Limnos\'s own run branches after the others', () => {
      expect(runBranchesLast(['limnos/r1/run', 'feature-x', 'limnos/r1/01-api', 'main'])).toEqual(['feature-x', 'main', 'limnos/r1/run', 'limnos/r1/01-api']);
      expect(runBranchesLast(['origin/limnos/r1/run', 'origin/main'])).toEqual(['origin/main', 'origin/limnos/r1/run']);
    });

    it('a failed listing leaves no choices and no error', async () => {
      const form = new NewRunForm({ startRun: () => Promise.resolve({ runId: 'r' }), listBranches: () => Promise.reject(new ApiFailure(422, 'bad', [{ code: 'not-a-repo', path: 'path', message: 'not a repo' }])) });
      form.select(withDefault);
      await flush();
      expect(form.branchChoices('backend')).toBeUndefined();
      expect(form.errors.value.byField.size).toBe(0);
      expect(form.errors.value.general).toEqual([]);
    });

    it('puts a bases.<name> error from starting the run on the base field', async () => {
      const form = new NewRunForm({
        startRun: () => Promise.reject(new ApiFailure(422, 'bad', [{ code: 'invalid-value', path: 'bases.backend', message: 'unknown ref nope' }])),
        listBranches: noBranches,
      });
      form.select(withDefault);
      form.setBase('backend', 'nope');
      expect(await form.start()).toBeUndefined();
      expect(form.errors.value.byField.get('bases.backend')?.[0]?.message).toBe('unknown ref nope');
      expect(form.errors.value.general).toEqual([]);
    });
  });
});
