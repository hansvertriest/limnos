import { describe, expect, it } from 'vitest';
import { ApiFailure } from '../api/ui-api-client';
import type { PipelineEntry, StartRunBody, StartedRun } from '../../contract/ui-api-contract';
import { NewRunForm, buildStartRunBody, missingInputs, pauseChoices } from './new-run-form';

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
    const form = new NewRunForm({ startRun: () => Promise.resolve({ runId: 'x' }) });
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
});
