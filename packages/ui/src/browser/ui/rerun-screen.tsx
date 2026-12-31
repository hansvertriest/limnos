import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import type { InputSpec, NodeView, Pipeline, RerunMode, RerunPreview, RunView } from '../../contract/ui-api-contract';
import {
  displayNode, pathParts, pauseTargetText, previewActionDisplay, shortSha, sliceDisplay, slicesOf,
} from '../presentation/node-presentation';
import { plural } from '../presentation/review-presentation';
import { api, fixNotes, router } from '../services';
import { RerunForm, initialDraft, pointOf, rerunCommandLine } from '../state/rerun-form';
import type { PipelineSource, PreviewState, RerunDraft } from '../state/rerun-form';
import { OfflineBanner } from './offline-banner';
import { Empty, Glyph, Hammer, Skeleton, Ticked } from './glyph';
import { FieldError } from './new-run-screen';
import { pipelineOf, useRunPipeline } from './run-data';
import { useResource } from './use-resource';

export interface RerunProps {
  readonly runId: string;
  readonly from?: string | undefined;
  readonly mode?: RerunMode | undefined;
  /** The repo whose review fix list fills in the extra context. */
  readonly fixes?: string | undefined;
}

/** Reforge / Patch from a point: a new run on top of a parent, with a live preview from planRerun. */
export function RerunScreen(props: RerunProps) {
  const view = useResource<RunView>(`run:${props.runId}`, () => api.getRun(props.runId));
  const pipelineResource = useRunPipeline(props.runId);
  const pipeline = pipelineOf(pipelineResource);
  const online = api.online.value;
  const head = (
    <div class="ph">
      <div class="ttl">Reforge or Patch from a point</div>
      <span class="mut">a new run on top of <span class="mono">{props.runId}</span></span>
      <span class="sp" />
      <a class="sec" style={{ textDecoration: 'none' }} href={router.href({ screen: 'run', runId: props.runId })}>Back to run</a>
    </div>
  );
  if (view.kind === 'error') {
    return <>{head}{online ? <Empty title="Can't open the run">{view.message}</Empty> : <OfflineBanner onRetry={() => location.reload()} />}</>;
  }
  if (view.kind === 'loading' || pipelineResource.kind === 'loading') {
    return <>{head}<div style={{ padding: '0 22px' }}><Skeleton lines={8} /></div></>;
  }
  return <>{head}{!online && <OfflineBanner onRetry={() => location.reload()} />}<Form {...props} view={view.value} pipeline={pipeline} /></>;
}

function Form({ runId, from, mode, fixes, view, pipeline }: RerunProps & { readonly view: RunView; readonly pipeline: Pipeline | undefined }) {
  const { form, draft, shown, choosePoint, chooseMode, launch, inputs } = useRerun({ runId, from, mode, fixes }, view, pipeline);
  const patch = draft.mode === 'patch';
  const errors = form.errors.value;
  return (
    <div class="rr2">
      <Points view={view} current={draft.from} preview={shown} onPick={choosePoint} />
      <div class="rrr">
        <FieldError errors={errors} field="from" />
        <RerunFields form={form} view={view} pipeline={pipeline} inputs={inputs} onMode={chooseMode} />
        <div class="cli"><b>limnos rerun</b> {rerunCommandLine(runId, draft)}</div>
        {errors.general.map((message, i) => <div key={i} class="ferr"><Ticked text={message} /></div>)}
        <div class="act">
          <button class="pri" disabled={!form.canLaunch || !api.online.value} onClick={() => void launch()}>
            {form.launching.value ? 'Starting…' : `${patch ? 'Patch' : 'Reforge'} from ${draft.from}`}
          </button>
          <span class="fnt" style={{ fontSize: '12px' }}>Fingerprint warnings also stream in live once the run starts.</span>
        </div>
      </div>
    </div>
  );
}

/** The Reforge / Patch form of a run: its state, and picking the point and the mode (both also in the URL) and launching. */
export function useRerun({ runId, from, mode, fixes }: RerunProps, view: RunView, pipeline: Pipeline | undefined) {
  const inputs = pipeline === undefined ? [] : Object.values(pipeline.inputs);
  const form = useMemo(
    () => new RerunForm(api, runId, initialDraft(from ?? view.nodes[0]?.path ?? '', mode ?? 'reforge'), inputs.filter(i => i.type !== 'git').map(i => i.name)),
    [runId],
  );
  useEffect(() => {
    form.refresh();
    return () => form.dispose();
  }, [form]);
  useFixListNote(form, runId, fixes);
  const draft = form.draft.value;
  const shown = shownPreview(form.preview.value);
  const choosePoint = (point: string): void => {
    form.set('from', point);
    const steps = (pipeline?.steps ?? []).map(step => step.id);
    if (draft.to !== '' && steps.indexOf(draft.to) < steps.indexOf(point.split(':')[0] ?? point)) {
      form.set('to', '');
    }
    router.navigate({ screen: 'rerun', runId, from: point, mode: draft.mode, ...fixes !== undefined ? { fixes } : {} }, { replace: true });
  };
  const chooseMode = (next: RerunMode): void => {
    form.set('mode', next);
    router.navigate({ screen: 'rerun', runId, from: draft.from, mode: next, ...fixes !== undefined ? { fixes } : {} }, { replace: true });
  };
  const launch = async (): Promise<void> => {
    const newRun = await form.launch();
    if (newRun !== undefined) {
      router.navigate({ screen: 'run', runId: newRun });
    }
  };
  return { form, draft, shown, choosePoint, chooseMode, launch, inputs };
}

/** The form's fields after the point: mode, extra context, pipeline, inputs, stop, pause, and the preview. */
export function RerunFields({ form, view, pipeline, inputs, onMode }: {
  readonly form: RerunForm;
  readonly view: RunView;
  readonly pipeline: Pipeline | undefined;
  readonly inputs: readonly InputSpec[];
  readonly onMode: (mode: RerunMode) => void;
}) {
  const draft = form.draft.value;
  const preview = form.preview.value;
  const shown = shownPreview(preview);
  const patch = draft.mode === 'patch';
  const errors = form.errors.value;
  return (
    <>
      <div class="fld">
        <div class="l">2 · Mode<small>how the steps from the point on start</small></div>
        <div>
          <div class="modes">
            <button class={`mode${patch ? '' : ' on'}`} onClick={() => onMode('reforge')}>
              <span class="rad" />
              <span><b>Reforge</b><small>Rebuild from here. The steps from the point on run again from scratch, on branches restored to just before the point.</small></span>
            </button>
            <button class={`mode${patch ? ' on' : ''}`} onClick={() => onMode('patch')}>
              <span class="rad" />
              <span><b><Hammer />Patch</b><small>Build on what exists. The steps from the point on start from the parent's code and outputs, and implement your extra context in them.</small></span>
            </button>
          </div>
          <FieldError errors={errors} field="mode" />
        </div>
      </div>
      <ExtraContext form={form} draft={draft} />
      <Source form={form} draft={draft} view={view} pipeline={pipeline} />
      <Inputs form={form} draft={draft} inputs={inputs} view={view} />
      <div class="fld">
        <div class="l">6 · Stop after<small><code>to</code> · optional</small></div>
        <div>
          <select value={draft.to} onChange={e => form.set('to', (e.target as HTMLSelectElement).value)}>
            <option value="">— run every step</option>
            {stepsFrom(pipeline, draft.from).map(step => <option key={step} value={step}>{step}</option>)}
          </select>
          <FieldError errors={errors} field="to" />
        </div>
      </div>
      <PauseAfterField form={form} draft={draft} number={7} />
      <Preview state={preview} shown={shown} draft={draft} number={8} />
    </>
  );
}

/** The preview to show: the latest answer, also while a newer one is on its way. */
function shownPreview(preview: PreviewState): RerunPreview | undefined {
  return preview.kind === 'ready' ? preview.preview : preview.kind === 'loading' ? preview.last : undefined;
}

/**
 * Opened from a review's Rerun with fixes: the note starts as the run's fix list (every PR's), the
 * one edited in the panel when it was, else the server's `run-fixes.md`.
 */
function useFixListNote(form: RerunForm, runId: string, repo: string | undefined): void {
  useEffect(() => {
    if (repo === undefined || form.draft.value.note !== '') {
      return;
    }
    const handed = fixNotes.take(runId, repo);
    if (handed !== undefined) {
      form.set('note', handed);
      return;
    }
    let live = true;
    api.getRunFixes(runId).then(fixes => {
      if (live && form.draft.value.note === '') {
        form.set('note', fixes.markdown);
      }
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [form, repo]);
}

/** 1 · Point: the parent's top-level steps and their slices; sub-steps are shown but not pickable. */
function Points({ view, current, preview, onPick }: {
  readonly view: RunView;
  readonly current: string;
  readonly preview: RerunPreview | undefined;
  readonly onPick: (point: string) => void;
}) {
  const reused = new Set((preview?.nodes ?? []).filter(n => n.action === 'reuse').map(n => n.path));
  const top = view.nodes.filter(n => !n.path.includes('/'));
  return (
    <div class="rrl">
      <div class="tsh"><span>1 · Point</span><span style={{ textTransform: 'none', letterSpacing: 0 }}>a step or a slice</span></div>
      {top.map(node => (
        <div key={node.path}>
          <button class={`pt${current === node.path ? ' on' : ''}${reused.has(node.path) ? ' reuse' : ''}`} onClick={() => onPick(node.path)}>
            <Glyph display={displayNode(node)} />
            <span>{node.path} <span class="kd">{node.kind}</span></span>
            <span class="tag">{node.path}</span>
          </button>
          {node.kind === 'stack' && [...slicesOf(view.nodes, node.path)].map(([key, subs]) => (
            <SlicePoint key={key} stack={node.path} sliceKey={key} subs={subs} runStatus={view.run.status} current={current} reused={reused} onPick={onPick} />
          ))}
        </div>
      ))}
      <div class="tnote" style={{ paddingLeft: '16px' }}>A rerun starts at a step or a slice, not at a sub-step.</div>
    </div>
  );
}

function SlicePoint({ stack, sliceKey, subs, runStatus, current, reused, onPick }: {
  readonly stack: string;
  readonly sliceKey: string;
  readonly subs: readonly NodeView[];
  readonly runStatus: RunView['run']['status'];
  readonly current: string;
  readonly reused: ReadonlySet<string>;
  readonly onPick: (point: string) => void;
}) {
  const point = pointOf(`${stack}/${sliceKey}`);
  const allReused = subs.length > 0 && subs.every(s => reused.has(s.path));
  return (
    <>
      <button class={`pt slc${current === point ? ' on' : ''}${allReused ? ' reuse' : ''}`} onClick={() => onPick(point)}>
        <Glyph display={sliceDisplay(subs, runStatus)} />
        <span>{sliceKey}</span>
        <span class="tag">{point}</span>
      </button>
      {subs.map(sub => (
        <div key={sub.path} class="pt sub"><Glyph display={displayNode(sub)} /><span>{pathParts(sub.path).sub}</span><span /></div>
      ))}
    </>
  );
}

/** 3 · Extra context: a note and attached files; required for a patch. */
function ExtraContext({ form, draft }: { readonly form: RerunForm; readonly draft: RerunDraft }) {
  const picker = useRef<HTMLInputElement>(null);
  const patch = draft.mode === 'patch';
  const problem = form.contextProblem;
  return (
    <div class="fld">
      <div class="l">3 · Extra context<small>{patch ? 'required for Patch' : 'optional'} · every agent step that runs again gets it</small></div>
      <div>
        <textarea
          rows={4}
          value={draft.note}
          placeholder={patch ? 'What should change in what was built? For example: sessions must be revocable per device…' : 'Anything the agents should know this time…'}
          onInput={e => form.set('note', (e.target as HTMLTextAreaElement).value)}
        />
        <div>
          {draft.files.map((file, k) => (
            <span key={`${file.name}:${k}`} class="fch"><span class="mono">{file.name}</span><button title="Remove" onClick={() => form.removeFile(k)}>×</button></span>
          ))}
          <button class="sec sm" onClick={() => picker.current?.click()}>Attach files…</button>
          <input ref={picker} type="file" multiple style={{ display: 'none' }} onChange={e => {
            const input = e.target as HTMLInputElement;
            form.addFiles([...input.files ?? []]);
            input.value = '';
          }} />
        </div>
        {problem !== undefined
          ? <div class="ferr">{problem}</div>
          : <FieldError errors={form.errors.value} field="extraContext" />}
        <div class="fnt" style={{ fontSize: '11px', marginTop: '6px' }}>
          Stored with the new run in <code>runs/&lt;id&gt;/extra-context/</code> and given to each agent step that runs again as a context path. It counts in their fingerprints.
        </div>
      </div>
    </div>
  );
}

/** 4 · Pipeline: the parent's snapshot, the current files, another file, or a folder. */
function Source({ form, draft, view, pipeline }: { readonly form: RerunForm; readonly draft: RerunDraft; readonly view: RunView; readonly pipeline: Pipeline | undefined }) {
  const choices: readonly [PipelineSource, string][] = [['snapshot', 'Parent snapshot'], ['current', 'Current files'], ['file', 'Another file'], ['folder', 'A folder']];
  const explain: Record<PipelineSource, ComponentChildren> = {
    snapshot: <>Exactly what <span class="mono">{view.run.id}</span> ran: <code>runs/{view.run.id}/pipeline/</code>.</>,
    current: <><code>{pipeline?.sourceFile ?? view.run.pipeline}</code> and its context files as they are on disk now.</>,
    file: <>Validated with the preview; the steps before the point must match the parent's.</>,
    folder: <>A folder laid out like a snapshot (<code>pipeline.yaml</code> and the files it references), relative to the project root: a review's suggested pipeline is <code>.limnos/reviews/&lt;run&gt;/suggested-pipeline</code>.</>,
  };
  const errors = form.errors.value;
  return (
    <div class="fld">
      <div class="l">4 · Pipeline<small>which YAML and context files</small></div>
      <div>
        <div class="segb">
          {choices.map(([value, label]) => <button key={value} class={draft.source === value ? 'on' : ''} onClick={() => form.set('source', value)}>{label}</button>)}
        </div>
        <div class="fnt" style={{ fontSize: '11.5px', marginTop: '6px' }}>{explain[draft.source]}</div>
        {draft.source === 'file' && (
          <input type="text" value={draft.pipelineFile} placeholder="pipelines/next.yaml" style={{ marginTop: '8px' }} onInput={e => form.set('pipelineFile', (e.target as HTMLInputElement).value)} />
        )}
        {draft.source === 'folder' && (
          <input type="text" value={draft.pipelineDir} placeholder=".limnos/reviews/<run>/suggested-pipeline" style={{ marginTop: '8px' }} onInput={e => form.set('pipelineDir', (e.target as HTMLInputElement).value)} />
        )}
        <FieldError errors={errors} field="pipeline" />
        <FieldError errors={errors} field="pipelineDir" />
        <FieldError errors={errors} field="snapshot" />
      </div>
    </div>
  );
}

/** 5 · Inputs: overrides of file and text inputs; repos always come from the parent. */
function Inputs({ form, draft, inputs, view }: { readonly form: RerunForm; readonly draft: RerunDraft; readonly inputs: readonly InputSpec[]; readonly view: RunView }) {
  const errors = form.errors.value;
  return (
    <div class="fld">
      <div class="l">5 · Inputs<small>overrides reach steps from the point on</small></div>
      <div>
        {inputs.length === 0 && <div class="fnt" style={{ fontSize: '12px', paddingTop: '6px' }}>The pipeline declares no inputs.</div>}
        <div class="kv" style={{ gridTemplateColumns: '110px 1fr', alignItems: 'center' }}>
          {inputs.map(input => {
            if (input.type === 'git') {
              return [<span key={`${input.name}:n`} class="mono">{input.name}</span>, <span key={`${input.name}:v`} class="fnt mono" style={{ fontSize: '11.5px' }}>repo: the parent's ({input.name} @ restored tips)</span>];
            }
            const was = view.run.inputs[input.name];
            const parentValue = was === undefined ? '' : was.type === 'text' ? was.value : was.source;
            return [
              <span key={`${input.name}:n`} class="mono">{input.name}</span>,
              <div key={`${input.name}:v`}>
                <input type="text" value={draft.inputs[input.name] ?? ''} placeholder={parentValue !== '' ? `parent: ${parentValue}` : input.type} onInput={e => form.setInput(input.name, (e.target as HTMLInputElement).value)} />
                <FieldError errors={errors} field={`inputs.${input.name}`} />
              </div>,
            ];
          })}
        </div>
        <FieldError errors={errors} field="inputs" />
      </div>
    </div>
  );
}

/** 7 · Preview: exactly what planRerun answered (r17), refreshed as the form changes. */
/**
 * Pause after: the choices are the preview's executing nodes (r27), so none show before the first
 * preview; a choice a new point or `to` leaves out is reset, and the hint says so.
 */
export function PauseAfterField({ form, draft, number }: { readonly form: RerunForm; readonly draft: RerunDraft; readonly number?: number }) {
  const choices = form.pauseChoices();
  const hint = form.pauseHint.value;
  return (
    <div class="fld">
      <div class="l">{number !== undefined && `${number} · `}Pause after<small><code>pauseAfter</code> · optional</small></div>
      <div>
        <select value={draft.pauseAfter} disabled={choices.length === 0 && draft.pauseAfter === ''} onChange={e => form.set('pauseAfter', (e.target as HTMLSelectElement).value)}>
          <option value="">— don't pause</option>
          {choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
        {hint !== undefined && <div class="fnt" style={{ fontSize: '11px', marginTop: '5px' }}>{hint}</div>}
        {hint === undefined && choices.length === 0 && <div class="fnt" style={{ fontSize: '11px', marginTop: '5px' }}>The choices are the nodes the preview runs; they show once it answers.</div>}
        <FieldError errors={form.errors.value} field="pauseAfter" />
      </div>
    </div>
  );
}

export function Preview({ state, shown, draft, number = 7 }: { readonly state: PreviewState; readonly shown: RerunPreview | undefined; readonly draft: RerunDraft; readonly number?: number | null }) {
  const status = state.kind === 'loading'
    ? <span class="ne" style={{ letterSpacing: 0, textTransform: 'none' }}>updating…</span>
    : null;
  return (
    <>
      <div class="fsec">{number !== null && `${number} · `}Preview {status}</div>
      {state.kind === 'waiting' && <div class="fnt" style={{ fontSize: '12px', padding: '8px 0' }}>{state.reason}</div>}
      {state.kind === 'invalid' && <div class="strip e"><span style={{ color: 'var(--fl)' }}>✗</span><span>The rerun can't start as it is: see the fields marked above.</span></div>}
      {state.kind === 'error' && <div class="strip e"><span style={{ color: 'var(--fl)' }}>✗</span><span>No preview: {state.message}</span></div>}
      {shown !== undefined && (state.kind === 'ready' || state.kind === 'loading') && (
        <div style={{ opacity: state.kind === 'loading' ? 0.55 : 1 }}><PreviewBody preview={shown} draft={draft} /></div>
      )}
      {shown === undefined && state.kind === 'loading' && <Skeleton lines={4} />}
    </>
  );
}

function PreviewBody({ preview, draft }: { readonly preview: RerunPreview; readonly draft: RerunDraft }) {
  const of = (action: RerunPreview['nodes'][number]['action']) => preview.nodes.filter(n => n.action === action);
  const reused = of('reuse');
  const skipped = of('skip');
  const item = (node: RerunPreview['nodes'][number], extra?: ComponentChildren) => (
    <div key={node.path} class="it">
      <Glyph display={previewActionDisplay(node.action)} />
      {node.path}
      {node.slicesRegenerated === true && <span class="on">slices made again: their nodes are known once the slice step has run</span>}
      {extra !== undefined && <span class="on">{extra}</span>}
      {node.pausesAfter === true && <span class="pz" title={preview.pauseAfter !== undefined ? pauseTargetText(preview.pauseAfter) : undefined}>⏸ pauses after this</span>}
    </div>
  );
  const patch = preview.mode === 'patch';
  const agentsAgain = preview.nodes.filter(n => n.kind === 'agent' && n.action !== 'reuse' && n.action !== 'skip');
  return (
    <>
      <div class="pv">
        <div class="pvb">
          <div class="hd"><span>Reused from the parent</span><span>{plural(reused.length, 'node')}</span></div>
          {reused.length === 0 ? <div class="it">nothing: every node runs</div> : reused.map(node => item(node, node.reusedFrom !== undefined && node.reusedFrom !== preview.parent ? `from ${node.reusedFrom}` : undefined))}
          <div class="hd" style={{ marginTop: '10px' }}><span>Branches restored at</span></div>
          {Object.entries(preview.restore).map(([repo, restore]) => {
            const last = restore.slices[restore.slices.length - 1];
            return <div key={repo} class="it">{repo} → {last !== undefined ? <span>{last.key} @ {shortSha(last.sha)}</span> : <span>run branch @ {shortSha(restore.sha)}</span>}</div>;
          })}
          {Object.keys(preview.restore).length === 0 && <div class="it">no repos</div>}
        </div>
        {patch
          ? (
            <div class="pvb patch">
              <div class="hd"><span><Hammer /> Patched on top of</span><span>{plural(of('patch').length, 'step')}</span></div>
              {of('patch').length === 0 ? <div class="it">none</div> : of('patch').map(node => item(node, node.kind === 'agent' ? 'its earlier result' : undefined))}
              {of('run').length > 0 && <><div class="hd" style={{ marginTop: '10px' }}><span>Run again on the patched code</span><span>{of('run').length}</span></div>{of('run').map(node => item(node))}</>}
              {of('fresh').length > 0 && <><div class="hd" style={{ marginTop: '10px' }}><span>Built fresh · no result in the parent</span><span>{of('fresh').length}</span></div>{of('fresh').map(node => item(node))}</>}
              {Object.entries(preview.replay ?? {}).map(([repo, replays]) => (
                <div key={repo}>
                  <div class="hd" style={{ marginTop: '10px' }}><span>Commits replayed · {repo}</span><span>{replays.reduce((n, r) => n + r.commits.length, 0)}</span></div>
                  {replays.map(replay => <div key={replay.path} class="it">{replay.path} <span class="on">{replay.commits.map(shortSha).join(' ')}</span></div>)}
                </div>
              ))}
              {skipped.length > 0 && <><div class="hd" style={{ marginTop: '10px' }}><span>Skipped after to</span><span>{skipped.length}</span></div>{skipped.map(node => item(node))}</>}
            </div>
          )
          : (
            <div class="pvb again">
              <div class="hd"><span>Forged again</span><span>{of('run').length + of('fresh').length} nodes</span></div>
              {[...of('run'), ...of('fresh')].map(node => item(node))}
              {skipped.length > 0 && <><div class="hd" style={{ marginTop: '10px' }}><span>Skipped after to</span><span>{skipped.length}</span></div>{skipped.map(node => item(node))}</>}
            </div>
          )}
      </div>
      {preview.pauseAfter !== undefined && (
        <div class="strip lvs pause" style={{ marginTop: '10px' }}><span>{pauseTargetText('')}<span class="mono">{preview.pauseAfter}</span></span><span class="fnt">then Resume continues it</span></div>
      )}
      <div class="reach">
        {preview.extraContext.length === 0
          ? 'No extra context: the steps run again with what the pipeline gives them.'
          : <>The extra context ({preview.extraContext.length} {preview.extraContext.length === 1 ? 'entry' : 'entries'}) reaches {agentsAgain.length} agent {agentsAgain.length === 1 ? 'step' : 'steps'}{agentsAgain.length > 0 && <>: {agentsAgain.map((n, i) => <span key={n.path}>{i > 0 && ', '}<span class="mono">{n.path}</span></span>)}</>}.</>}
        {patch && ' Each patched agent step gets the patch preamble, its earlier result and the extra context. Command steps run again unchanged on the patched code.'}
      </div>
      {preview.extraContext.length > 0 && (
        <div class="kv" style={{ marginTop: '8px' }}>
          {preview.extraContext.map((entry, i) => [
            <span key={`${i}:w`} class="mono">{entry.addedBy !== undefined ? `from ${entry.addedBy}` : 'new'}</span>,
            <span key={`${i}:v`} class={entry.addedBy === undefined ? 'xl' : ''}>{entry.kind === 'text' ? entry.note : <span class="mono">{entry.source}</span>}</span>,
          ])}
        </div>
      )}
      {preview.warnings.map((warning, i) => (
        <div key={i} class="strip w" style={{ marginTop: '12px' }}><span>⚠</span><span><Ticked text={warning} /></span></div>
      ))}
      {preview.warnings.length === 0 && draft.source === 'snapshot' && reused.length > 0 && (
        <div class="fnt" style={{ fontSize: '12px', marginTop: '12px' }}>No fingerprint warnings: the reused nodes resolve the same as in the parent.</div>
      )}
      <div class="fnt" style={{ fontSize: '11px', marginTop: '8px' }}>Pipeline: <span class="mono">{preview.pipeline.file}</span>{preview.pipeline.snapshot ? ' (snapshot)' : ''}.</div>
    </>
  );
}

/** The top-level steps a rerun from `point` can stop after. */
function stepsFrom(pipeline: Pipeline | undefined, point: string): string[] {
  const steps = (pipeline?.steps ?? []).map(step => step.id);
  const start = steps.indexOf(point.split(':')[0] ?? point);
  return start < 0 ? steps : steps.slice(start);
}
