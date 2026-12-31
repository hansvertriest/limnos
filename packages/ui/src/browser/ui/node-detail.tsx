import { useMemo, useState } from 'preact/hooks';
import { Fragment } from 'preact';
import type { ComponentChildren } from 'preact';
import type { LogStream, NodeContextEntry, Slice, TooLarge, TranscriptEntry } from '../../contract/ui-api-contract';
import {
  displayNode, formatDuration, formatTokens, formatUsd, pathParts, repoContextRows, shortSha, sliceDisplay, slicesOf, stackDisplay, stepWarningRows,
  tabsFor, transcriptLine,
} from '../presentation/node-presentation';
import { api, router, runView } from '../services';
import { pointOf } from '../state/rerun-form';
import type { LiveEntry, LiveNode, RunViewState } from '../state/run-view-state';
import { now } from './clock';
import { Empty, Glyph, Hammer, Pill, Skeleton, Ticked } from './glyph';
import { Markdown } from './markdown';
import type { ContextSourceDef, OutputDef } from './run-data';
import { baseName, declaredOutputs, pipelineOf, sliceFor, stepDefinition, useRunPipeline, useSlices } from './run-data';
import { Strata } from './strata';
import { TooLargeNote } from './too-large';
import { useResource } from './use-resource';
import type { Resource } from './use-resource';

/** The detail pane: the selected node (with its tabs) or the selected slice. */
export function Detail({ state }: { readonly state: RunViewState }) {
  const pipeline = pipelineOf(useRunPipeline(state.run.id));
  const selected = state.selected;
  if (selected === null) {
    return <div class="dt"><div class="dc"><Empty>Pick a node in the timeline.</Empty></div></div>;
  }
  const node = state.nodes.find(n => n.path === selected);
  if (node === undefined) {
    return <SliceDetail state={state} slicePath={selected} />;
  }
  const tabs = tabsFor(node);
  const tab = tabs.find(t => t.id === state.tab)?.id ?? tabs[0]?.id ?? 'out';
  const display = node.kind === 'stack' ? stackDisplay(node, state.nodes) : displayNode(node);
  const point = pointOf(node.path);
  return (
    <div class="dt">
      <div class="dh">
        <div class="rt">
          <Glyph display={display} mark={false} />
          <span class="dpath">{node.path}</span>
          <Pill display={display} />
          <span class="sp" />
          <RerunButtons runId={state.run.id} point={point} />
        </div>
        <div class="facts">{nodeFacts(node).map((fact, i) => <span key={i}>{fact}</span>)}</div>
        <StepWarnings node={node} />
      </div>
      <div class="tabs">
        {tabs.map(t => (
          <button key={t.id} class={`tab${t.id === tab ? ' on' : ''}`} onClick={() => router.navigate({ screen: 'run', runId: state.run.id, node: node.path, tab: t.id })}>{t.label}</button>
        ))}
      </div>
      <div class="dc">
        <TabBody state={state} node={node} tab={tab} outputs={declaredOutputs(stepDefinition(pipeline, node.path))} pipelineLoaded={pipeline !== undefined} onTab={id => runView.setTab(id)} />
      </div>
    </div>
  );
}

/** The warnings the step gave itself, as stored: never a status, only something to look at (r19). */
function StepWarnings({ node }: { readonly node: LiveNode }) {
  const rows = stepWarningRows(node);
  if (rows.length === 0) {
    return null;
  }
  return (
    <div class="swn">
      <div class="fsec">Step warnings</div>
      <ul>{rows.map((message, i) => <li key={i}>⚠ <Ticked text={message} /></li>)}</ul>
    </div>
  );
}

/** Opens the Reforge / Patch form from this point, with the mode preselected. */
function RerunButtons({ runId, point }: { readonly runId: string; readonly point: string }) {
  return (
    <span class="split">
      <a class="sec" style={{ textDecoration: 'none' }} href={router.href({ screen: 'rerun', runId, from: point, mode: 'reforge' })}>Reforge from <code>{point}</code></a>
      <a class="sec" style={{ textDecoration: 'none' }} href={router.href({ screen: 'rerun', runId, from: point, mode: 'patch' })}><Hammer />Patch</a>
    </span>
  );
}

function nodeFacts(node: LiveNode): ComponentChildren[] {
  const facts: ComponentChildren[] = [];
  const display = displayNode(node);
  if (display.status === 'running' && node.startedAt !== undefined) {
    facts.push(<>running <b>{formatDuration(now.value - Date.parse(node.startedAt))}</b></>);
    if (node.kind === 'agent') {
      facts.push(<>{node.messageCount !== undefined && <>{node.messageCount} messages · </>}cost and turns arrive when it finishes</>);
    }
  }
  if (node.durationMs !== undefined && display.status !== 'running') {
    facts.push(<>duration <b>{formatDuration(node.durationMs)}</b></>);
  }
  if (node.costUsd !== undefined) {
    facts.push(<>cost <b>{formatUsd(node.costUsd)}</b></>);
  }
  if (node.turns !== undefined) {
    facts.push(<>turns <b>{node.turns}</b></>);
  }
  if (node.tokens !== undefined) {
    facts.push(<>tokens <b>{formatTokens(node.tokens)}</b>{node.tokens.cacheRead !== undefined && <span class="fnt"> · cache read {formatTokens({ input: node.tokens.cacheRead, output: 0 }).split(' ')[0]}</span>}</>);
  }
  if (node.exitCode !== undefined) {
    facts.push(<>exit code <b>{node.exitCode}</b></>);
  }
  if (node.reusedFrom !== undefined) {
    facts.push(<>reused from <a class="mono lnk" href={router.href({ screen: 'run', runId: node.reusedFrom, node: node.path })}>{node.reusedFrom}</a></>);
  }
  if (node.patchedFrom !== undefined) {
    const replayed = Object.entries(node.replayed ?? {}).map(([repo, commits]) => `${repo}@${shortSha(commits.at(-1))}`).join(' ');
    facts.push(<><Hammer /> patched on top of <a class="mono lnk" href={router.href({ screen: 'run', runId: node.patchedFrom, node: node.path })}>{node.patchedFrom}</a> {replayed !== '' ? <span class="mono">{replayed}</span> : <span class="fnt">its earlier outputs</span>}</>);
  }
  if (node.resolvedConflicts !== undefined && node.resolvedConflicts.length > 0) {
    facts.push(<>resolved conflicts <b>{node.resolvedConflicts.map(c => `${c.repo}: ${c.files.length} file${c.files.length === 1 ? '' : 's'}`).join(', ')}</b></>);
  }
  if (node.error !== undefined && display.status !== 'cancelled') {
    facts.push(<span style={{ color: 'var(--fl)' }}>{node.error}</span>);
  }
  return facts;
}

/** The empty state of a node that hasn't run, or undefined. */
function notRun(node: LiveNode, state: RunViewState, what: string): ComponentChildren | undefined {
  const status = displayNode(node).status;
  if (status === 'pending') {
    return <Empty title="Unlit">This node hasn't started. {what} appear when it has run.</Empty>;
  }
  if (status === 'skipped') {
    const failed = state.nodes.find(n => n.status === 'failed' && n.kind !== 'stack');
    return <Empty title="Skipped">The run stopped before this node{failed !== undefined && <>, at <code>{failed.label}</code></>}.</Empty>;
  }
  return undefined;
}

/** What a node's tab shows. */
export function TabBody({ state, node, tab, outputs, pipelineLoaded, onTab, errorsFirst = false }: {
  readonly state: RunViewState;
  readonly node: LiveNode;
  readonly tab: string;
  readonly outputs: readonly OutputDef[];
  readonly pipelineLoaded: boolean;
  /** Opens another of the node's tabs. */
  readonly onTab: (tab: string) => void;
  /** Logs open on stderr when something was written to it. */
  readonly errorsFirst?: boolean;
}) {
  switch (tab) {
    case 'out':
      return notRun(node, state, 'Outputs') ?? <OutputsTab state={state} node={node} outputs={outputs} pipelineLoaded={pipelineLoaded} onTab={onTab} />;
    case 'tx':
      return notRun(node, state, 'Transcript lines') ?? <TranscriptTab state={state} node={node} />;
    case 'ctx':
      return <ContextTab state={state} node={node} />;
    case 'commits':
      return notRun(node, state, 'Commits') ?? <CommitsTab state={state} node={node} />;
    case 'fp':
      return notRun(node, state, 'The fingerprint') ?? <FingerprintTab state={state} node={node} />;
    case 'logs':
      return notRun(node, state, 'Logs') ?? <LogsTab state={state} node={node} errorsFirst={errorsFirst} />;
    case 'br':
      return <Strata state={state} stack={node.path} />;
    case 'sl':
      return <SlicesTable state={state} stack={node.path} />;
    default:
      return <Empty>Unknown tab.</Empty>;
  }
}

function Loading<T>({ resource, children }: { readonly resource: Resource<T>; readonly children: (value: T) => ComponentChildren }) {
  if (resource.kind === 'loading') {
    return <Skeleton lines={4} full />;
  }
  if (resource.kind === 'error') {
    return <div class="strip e"><i class="g F" /><span>{resource.message}</span></div>;
  }
  return <>{children(resource.value)}</>;
}

// ---- outputs --------------------------------------------------------------------------------

function OutputsTab({ state, node, outputs, pipelineLoaded, onTab }: { readonly state: RunViewState; readonly node: LiveNode; readonly outputs: readonly OutputDef[]; readonly pipelineLoaded: boolean; readonly onTab: (tab: string) => void }) {
  const status = displayNode(node).status;
  const names = Object.keys(node.outputs);
  const [picked, setPicked] = useState<string | null>(null);
  if (status === 'running') {
    return <Empty title="Forging">Outputs are written when the step finishes. {node.kind === 'agent' && <>Watch the <button class="lnk" onClick={() => onTab('tx')}>transcript</button> meanwhile.</>}</Empty>;
  }
  if (status === 'cancelled') {
    return <Empty title="Cancelled">The step was stopped before it wrote its outputs.</Empty>;
  }
  if (names.length === 0) {
    if (node.kind === 'command' && outputs.length === 0) {
      return <Empty>This step declares no outputs. Its result is its exit code and its <button class="lnk" onClick={() => onTab('logs')}>logs</button>.</Empty>;
    }
    return <Empty>No outputs were recorded{node.status === 'failed' ? ': the step failed' : ''}.{!pipelineLoaded && ' '}</Empty>;
  }
  const name = picked !== null && names.includes(picked) ? picked : names[0] ?? '';
  const spec = outputs.find(o => o.name === name);
  return (
    <>
      <div class="subt">
        {names.map(n => (
          <button key={n} class={`chip${n === name ? ' on' : ''}`} onClick={() => setPicked(n)}>{n} <span class="fnt mono">{baseName(node.outputs[n] ?? '')}</span></button>
        ))}
      </div>
      <OutputBody runId={state.run.id} node={node} name={name} type={spec?.type ?? (name === 'summary' ? 'md' : undefined)} />
      <div class="note mono">runs/{state.run.id}/steps/{node.path}/out/</div>
    </>
  );
}

function OutputBody({ runId, node, name, type }: { readonly runId: string; readonly node: LiveNode; readonly name: string; readonly type: string | undefined }) {
  const output = useResource(`out:${runId}:${node.path}:${name}:${node.status}:${node.finishedAt ?? ''}`, () => api.readOutput(runId, node.path, name));
  return (
    <Loading resource={output}>
      {value => value.tooLarge !== undefined
        ? <TooLargeNote tooLarge={value.tooLarge} runId={runId} path={node.path} file={{ kind: 'output', name }} />
        : <RenderedOutput text={value.text} type={type ?? guessType(node.outputs[name] ?? '')} />}
    </Loading>
  );
}

function guessType(file: string): string | undefined {
  return file.endsWith('.md') ? 'md' : file.endsWith('.json') ? 'json' : undefined;
}

function RenderedOutput({ text, type }: { readonly text: string; readonly type: string | undefined }) {
  if (type === 'md') {
    return <Markdown text={text} />;
  }
  if (type === 'slices') {
    const slices = parseSlices(text);
    if (slices !== undefined) {
      return (
        <>
          <table class="tsl">
            <thead><tr><th>#</th><th>id</th><th>title</th><th>repos</th><th>dependsOn</th></tr></thead>
            <tbody>
              {slices.map((s, i) => (
                <tr key={s.id}><td class="mono">{String(i + 1).padStart(2, '0')}</td><td class="mono">{s.id}</td><td>{s.title}</td><td class="mono">{(s.repos ?? []).join(', ')}</td><td class="mono fnt">{(s.dependsOn ?? []).join(', ') || '—'}</td></tr>
              ))}
            </tbody>
          </table>
          <div class="note">Rendered from the slice list (type <code>slices</code>).</div>
        </>
      );
    }
  }
  if (type === 'json' || type === 'slices') {
    let pretty = text;
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Not valid JSON: show it as written.
    }
    return <pre class="log json">{pretty}</pre>;
  }
  return <pre class="log">{text}</pre>;
}

function parseSlices(text: string): readonly Slice[] | undefined {
  try {
    const parsed = JSON.parse(text) as { slices?: Slice[] } | Slice[];
    return Array.isArray(parsed) ? parsed : parsed.slices;
  } catch {
    return undefined;
  }
}

// ---- transcript and logs --------------------------------------------------------------------

/**
 * Joins what was read from disk with the live lines that came after: the live lines whose
 * sequence number is past the one seen when the read started, minus any the read already had.
 */
function joinLive(read: readonly TranscriptEntry[], live: readonly LiveEntry[], seenSeq: number): TranscriptEntry[] {
  const after = live.filter(e => e.seq > seenSeq).map(e => e.entry);
  let overlap = Math.min(read.length, after.length);
  while (overlap > 0) {
    const tail = read.slice(read.length - overlap);
    if (tail.every((entry, i) => JSON.stringify(entry) === JSON.stringify(after[i]))) {
      break;
    }
    overlap -= 1;
  }
  return [...read, ...after.slice(overlap)];
}

function TranscriptTab({ state, node }: { readonly state: RunViewState; readonly node: LiveNode }) {
  const key = `tx:${state.run.id}:${node.path}:${node.status}`;
  const seenSeq = useMemo(() => state.lastSeq, [key]);
  const transcript = useResource(key, () => api.readTranscript(state.run.id, node.path));
  const live = state.live[node.path] ?? [];
  const running = displayNode(node).status === 'running';
  return (
    <Loading resource={transcript}>
      {read => {
        if (!Array.isArray(read)) {
          return <TooLargeNote tooLarge={(read as { readonly tooLarge: TooLarge }).tooLarge} runId={state.run.id} path={node.path} file={{ kind: 'transcript' }} />;
        }
        const entries = joinLive(read as readonly TranscriptEntry[], live, seenSeq).filter(e => e.type === 'message');
        return (
          <div class="tx">
            {entries.length === 0 && !running && <Empty>No messages were recorded.</Empty>}
            {entries.map((entry, i) => {
              const line = transcriptLine(entry);
              switch (line.kind) {
                case 'text':
                  return <div key={i} class="a"><Markdown text={line.text} /></div>;
                case 'tool':
                  return <div key={i} class="t"><b>{line.tool}</b><span>{line.input}</span></div>;
                case 'error':
                  return <div key={i} class="er">✗ {line.text}</div>;
                case 'log':
                  return null;
              }
            })}
            {running && <div class="forging"><i class="g L" />forging · {entries.length} messages so far</div>}
            <div class="note">
              Tool results aren't recorded, only the calls and tool errors.{' '}
              {running ? (state.owned ? 'Live from Message events.' : 'This run was started from a terminal: messages show when the step has finished.') : 'From transcript.jsonl.'}
            </div>
          </div>
        );
      }}
    </Loading>
  );
}

function LogsTab({ state, node, errorsFirst }: { readonly state: RunViewState; readonly node: LiveNode; readonly errorsFirst: boolean }) {
  const [picked, setStream] = useState<LogStream | null>(null);
  const key = `log:${state.run.id}:${node.path}:${node.status}`;
  const seenSeq = useMemo(() => state.lastSeq, [key]);
  const stdout = useResource(`${key}:stdout`, () => api.readLog(state.run.id, node.path, 'stdout'));
  const stderr = useResource(`${key}:stderr`, () => api.readLog(state.run.id, node.path, 'stderr'));
  const live = (state.live[node.path] ?? []).filter(e => e.seq > seenSeq && e.entry.type === 'log');
  const textOf = (s: LogStream, resource: Resource<{ text: string | null }>): string => {
    const read = resource.kind === 'ready' && resource.value.text !== null ? resource.value.text : '';
    const added = live.map(e => e.entry).filter(e => e.type === 'log' && e.stream === s).map(e => e.text).join('');
    return added !== '' && read.endsWith(added) ? read : read + added;
  };
  const out = textOf('stdout', stdout);
  const err = textOf('stderr', stderr);
  const hasErrors = err !== '' || (stderr.kind === 'ready' && stderr.value.tooLarge !== undefined);
  const stream = picked ?? (errorsFirst && hasErrors ? 'stderr' : 'stdout');
  const shown = stream === 'stdout' ? out : err;
  const resource = stream === 'stdout' ? stdout : stderr;
  return (
    <>
      <div class="subt">
        <button class={`chip${stream === 'stdout' ? ' on' : ''}`} onClick={() => setStream('stdout')}>stdout.log {out === '' && <span class="fnt">empty</span>}</button>
        <button class={`chip${stream === 'stderr' ? ' on' : ''}`} onClick={() => setStream('stderr')}>stderr.log {err === '' ? <span class="fnt">empty</span> : <span class="fnt">{err.split('\n').filter(Boolean).length} lines</span>}</button>
      </div>
      {resource.kind === 'ready' && resource.value.tooLarge !== undefined
        ? <TooLargeNote tooLarge={resource.value.tooLarge} runId={state.run.id} path={node.path} file={{ kind: 'log', stream }} />
        : resource.kind === 'loading' && shown === ''
          ? <Skeleton lines={3} full />
          : <pre class="log">{shown === '' ? <span class="fnt">nothing written to {stream}</span> : shown}{displayNode(node).status === 'running' && <span class="w">{'\n'}running…</span>}</pre>}
      <div class="note">
        {node.exitCode !== undefined && <>exit code {node.exitCode} · </>}
        {node.reusedFrom !== undefined ? `copied from ${node.reusedFrom}` : displayNode(node).status === 'running' ? 'streamed live from Log events' : `runs/${state.run.id}/steps/${node.path}/`}
      </div>
    </>
  );
}

// ---- context --------------------------------------------------------------------------------

function ContextTab({ state, node }: { readonly state: RunViewState; readonly node: LiveNode }) {
  const pipeline = pipelineOf(useRunPipeline(state.run.id));
  const definition = stepDefinition(pipeline, node.path);
  const files = useResource<NodeContextEntry[]>(`ctx:${state.run.id}:${node.path}:${node.status}`, () => api.readContext(state.run.id, node.path));
  const [open, setOpen] = useState<string | null>(null);
  const reused = node.status === 'reused';
  const sawExtra = !reused && state.run.extraContext.length > 0 && node.kind === 'agent';
  const sources: { label: string; value: string }[] = [];
  // The repo context comes first, as in the bundle, for the repos the engine recorded on the node (none on older runs).
  const repoRows = pipeline !== undefined && definition?.kind === 'agent'
    ? repoContextRows(pipeline, node.repos, definition.context.flatMap(source => source.source === 'file' ? [source.file] : []))
    : [];
  if (definition !== undefined && definition.kind === 'agent') {
    if (definition.instructions !== undefined) {
      sources.push({ label: 'instructions', value: definition.instructions });
    }
    for (const source of definition.context) {
      sources.push(describeSource(source));
    }
  }
  const status = displayNode(node).status;
  return (
    <>
      {reused && state.run.extraContext.length > 0 && (
        <div class="strip w" style={{ margin: '0 0 12px' }}><span>i</span><span>Reused: this node was copied from <span class="mono">{node.reusedFrom}</span> and never saw this run's extra context.</span></div>
      )}
      <div class="fnt" style={{ fontSize: '12px', marginBottom: '10px' }}>What the step was given, in order. The prompt names each one.{sawExtra && ' Marked rows are new in this rerun.'}</div>
      {node.kind === 'command' && <Empty>A command step has no context; it reaches earlier outputs through templates.</Empty>}
      <div class="kv">
        {repoRows.map(row => (
          <Fragment key={`r${row.file}`}>
            <span>{row.label}</span>
            <span class="mono">{row.file}</span>
          </Fragment>
        ))}
        {sawExtra && state.run.extraContext.map((entry, i) => (
          <Fragment key={`x${i}`}>
            <span class="xl">extra context · {entry.kind}</span>
            <span class="mono">{entry.kind === 'text' ? entry.note : entry.source}</span>
          </Fragment>
        ))}
        {node.patchedFrom !== undefined && (
          <>
            <span class="xl">patched · earlier result</span>
            <span class="mono">from {node.patchedFrom}{Object.keys(node.replayed ?? {}).length > 0 ? `, commits replayed in ${Object.keys(node.replayed ?? {}).join(', ')}` : ''}</span>
          </>
        )}
        {sources.map((source, i) => (
          <Fragment key={`s${i}`}>
            <span>{source.label}</span>
            <span class="mono">{source.value}</span>
          </Fragment>
        ))}
        {files.kind === 'ready' && files.value.map(file => (
          <Fragment key={file.path}>
            <span>{file.label}</span>
            <button class="mono" onClick={() => setOpen(open === file.path ? null : file.path)}>{file.path}</button>
          </Fragment>
        ))}
      </div>
      {files.kind === 'loading' && status !== 'pending' && <Skeleton lines={2} full />}
      {files.kind === 'ready' && open !== null && (
        <ContextFile runId={state.run.id} path={node.path} files={files.value} open={open} />
      )}
      <div class="note">From the step definition in the run's pipeline snapshot, and the files the engine wrote into <code>context/</code>{files.kind === 'ready' && files.value.length > 0 ? ' (click one to read it)' : ''}.</div>
    </>
  );
}

/** The context file opened: its text, or too large to show with Open raw (by its index in `GET …/context`). */
function ContextFile({ runId, path, files, open }: { readonly runId: string; readonly path: string; readonly files: readonly NodeContextEntry[]; readonly open: string }) {
  const index = files.findIndex(f => f.path === open);
  const file = files[index];
  if (file === undefined) {
    return null;
  }
  return (
    <div class="ctxf">
      {file.tooLarge !== undefined
        ? <TooLargeNote tooLarge={file.tooLarge} runId={runId} path={path} file={{ kind: 'context', index }} />
        : <pre class="log">{file.text}</pre>}
    </div>
  );
}

function describeSource(source: ContextSourceDef): { label: string; value: string } {
  switch (source.source) {
    case 'input':
      return { label: `input: ${source.input}`, value: `inputs/${source.input}` };
    case 'step':
      return { label: `step: ${source.step}${source.output !== undefined ? ` · ${source.output}` : ''}`, value: `steps/${source.step}/out/` };
    case 'file':
      return { label: 'file', value: source.file };
    case 'repo':
      return { label: `repo: ${source.repo}`, value: source.paths.join(', ') };
    case 'slice':
      return { label: `slice: ${source.slice}${source.output !== undefined ? ` · ${source.output}` : ''}`, value: source.slice === 'current' ? 'context/slice.json' : `the previous slice's ${source.output ?? ''}` };
    case 'slices':
      return { label: 'slices: all', value: 'the whole slice list' };
  }
}

// ---- commits and fingerprint ----------------------------------------------------------------

function branchOf(state: RunViewState, repo: string, path: string): string | undefined {
  const refs = state.refs?.[repo];
  const slice = pathParts(path).slice;
  return slice !== undefined ? refs?.slices[slice]?.branch ?? refs?.branch : refs?.branch;
}

function CommitsTab({ state, node }: { readonly state: RunViewState; readonly node: LiveNode }) {
  const status = displayNode(node).status;
  const commits = Object.entries(node.commits);
  if (status === 'running') {
    return <Empty title="Not committed yet">The engine commits when the step finishes.</Empty>;
  }
  if (status === 'cancelled') {
    return <Empty>No commit: the step was cancelled. Its uncommitted changes stay in the worktree.</Empty>;
  }
  if (commits.length === 0) {
    return <Empty>No commits: this step made no changes, or it doesn't commit (<code>git.commit: none</code>).</Empty>;
  }
  return (
    <>
      <table class="tcm">
        <thead><tr><th>Repo</th><th>Branch</th><th>SHA</th><th></th></tr></thead>
        <tbody>
          {commits.map(([repo, sha]) => (
            <Fragment key={repo}>
              <tr>
                <td>{repo}</td>
                <td class="mono">{branchOf(state, repo, node.path) ?? ''}</td>
                <td class="mono">{shortSha(sha)}</td>
                <td class="mut">{node.patchedFrom !== undefined ? <><Hammer /> patch</> : ''}</td>
              </tr>
              {(node.replayed?.[repo] ?? []).map(replayed => (
                <tr key={`${repo}-${replayed}`}><td></td><td class="fnt">↻ replayed from {node.patchedFrom}</td><td class="mono fnt">{shortSha(replayed)}</td><td></td></tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
      {(node.resolvedConflicts ?? []).length > 0 && (
        <div class="strip w"><span>⚠</span><span>The replay conflicted and the agent resolved it: {(node.resolvedConflicts ?? []).map(c => `${c.repo} (${c.files.join(', ')})`).join('; ')}.</span></div>
      )}
      {node.reusedFrom !== undefined && <div class="note">Reused: the branch was recreated under this run at the parent's SHA.</div>}
      <div class="act"><button class="sec" disabled>Show diff</button><span class="fnt" style={{ fontSize: '11px' }}>per-node diffs come later</span></div>
    </>
  );
}

function FingerprintTab({ state, node }: { readonly state: RunViewState; readonly node: LiveNode }) {
  const fingerprint = node.fingerprint;
  if (fingerprint === undefined) {
    return <Empty>No fingerprint was recorded for this node.</Empty>;
  }
  const warning = state.warnings.find(w => w.path === node.path);
  return (
    <>
      {warning !== undefined && <div class="strip w" style={{ margin: '0 0 12px' }}><span>⚠</span><span>{warning.message}</span></div>}
      <div class="kv">
        <span>hash</span><span class="mono">sha256:{fingerprint.hash.slice(0, 16)}…</span>
        {Object.entries(fingerprint.components).map(([component, hash]) => {
          const changed = warning?.changed?.includes(component) === true;
          return (
            <Fragment key={component}>
              <span>{component}</span>
              <span class="mono" style={changed ? { color: 'var(--ok)' } : {}}>{hash.slice(0, 12)}{changed && '  ⚠ changed since the parent'}</span>
            </Fragment>
          );
        })}
      </div>
      <div class="note">A reused node keeps its parent's fingerprint. When it would resolve differently now, the run gets a warning naming the components.</div>
    </>
  );
}

// ---- stacks and slices ----------------------------------------------------------------------

function SlicesTable({ state, stack }: { readonly state: RunViewState; readonly stack: string }) {
  const pipeline = pipelineOf(useRunPipeline(state.run.id));
  const slices = useSlices(state, pipeline, stack);
  const groups = [...slicesOf(state.nodes, stack).entries()];
  if (groups.length === 0) {
    return <Empty>No slices yet: they appear when the slice list is ready.</Empty>;
  }
  return (
    <table>
      <thead><tr><th></th><th>Slice</th><th>Repos</th><th class="num">Duration</th><th class="num">Cost</th></tr></thead>
      <tbody>
        {groups.map(([key, nodes]) => {
          const display = sliceDisplay(nodes, state.run.status);
          const slice = sliceFor(slices, key);
          const duration = nodes.filter(n => n.status !== 'reused').reduce((sum, n) => sum + (n.durationMs ?? 0), 0);
          const cost = nodes.filter(n => n.status !== 'reused').reduce((sum, n) => sum + (n.costUsd ?? 0), 0);
          return (
            <tr key={key} class="rr" onClick={() => router.navigate({ screen: 'run', runId: state.run.id, node: `${stack}/${key}` })}>
              <td><Glyph display={display} /></td>
              <td><span class="mono">{key}</span> <span class="mut">{slice?.title ?? state.sliceTitles[`${stack}/${key}`] ?? ''}</span></td>
              <td class="mono">{(slice?.repos ?? []).join(', ')}</td>
              <td class="num mono">{display.status === 'running' ? <span style={{ color: 'var(--em)' }}>forging</span> : duration > 0 ? formatDuration(duration) : '—'}</td>
              <td class="num mono">{cost > 0 ? formatUsd(cost) : '—'}{display.status === 'reused' && <span class="fnt"> reused</span>}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function SliceDetail({ state, slicePath }: { readonly state: RunViewState; readonly slicePath: string }) {
  const parts = pathParts(slicePath);
  const key = parts.slice ?? '';
  const pipeline = pipelineOf(useRunPipeline(state.run.id));
  const slices = useSlices(state, pipeline, parts.step);
  const groups = slicesOf(state.nodes, parts.step);
  const nodes = groups.get(key) ?? [];
  const display = sliceDisplay(nodes, state.run.status);
  const slice = sliceFor(slices, key);
  const position = [...groups.keys()].indexOf(key) + 1;
  const point = pointOf(slicePath);
  return (
    <div class="dt">
      <div class="dh">
        <div class="rt">
          <Glyph display={display} mark={false} />
          <span class="dpath">{slicePath}</span>
          <Pill display={display} />
          <span class="sp" />
          <RerunButtons runId={state.run.id} point={point} />
        </div>
        <div class="facts">
          <span>slice <b>{position} of {groups.size}</b></span>
          {slice?.repos !== undefined && <span>repos <b>{slice.repos.join(', ')}</b></span>}
          <span>dependsOn <b>{(slice?.dependsOn ?? []).join(', ') || '—'}</b></span>
        </div>
      </div>
      <div class="tabs"><span class="tab on">Slice</span></div>
      <div class="dc">
        {slices.kind === 'loading' ? <Skeleton lines={3} full /> : slice !== undefined ? (
          <SliceText slice={slice} />
        ) : <div class="mut">{state.sliceTitles[slicePath] ?? 'The slice list is not readable.'}</div>}
        <div class="fsec" style={{ marginTop: '20px' }}>Sub-steps</div>
        {nodes.map(n => <SubStepRow key={n.path} state={state} node={n} />)}
        <div class="fsec" style={{ marginTop: '22px', marginBottom: '10px' }}>Branches</div>
        <Strata state={state} stack={parts.step} highlight={key} />
        <div class="note">From the slice list and the run's branch refs.</div>
      </div>
    </div>
  );
}

/** A slice as its list describes it: title, description and acceptance. */
export function SliceText({ slice }: { readonly slice: Slice }) {
  return (
    <div class="md">
      <div class="h">{slice.title}</div>
      <Markdown text={slice.description} />
      {(slice.acceptance ?? []).length > 0 && (
        <>
          <div class="h2">Acceptance</div>
          <ul>{(slice.acceptance ?? []).map((a, i) => <li key={i}>{a}</li>)}</ul>
        </>
      )}
    </div>
  );
}

function SubStepRow({ state, node }: { readonly state: RunViewState; readonly node: LiveNode }) {
  const display = displayNode(node);
  return (
    <button class={`trow ${display.tone}`} onClick={() => router.navigate({ screen: 'run', runId: state.run.id, node: node.path })}>
      <Glyph display={display} />
      <span class="nm"><span>{pathParts(node.path).sub ?? node.path}</span><span class="kd">{node.kind}</span></span>
      <span class="mx">
        {display.status === 'running' && node.startedAt !== undefined && <span class="lv">{formatDuration(now.value - Date.parse(node.startedAt))}</span>}
        {display.status === 'reused' && <span class="fnt">reused</span>}
        {node.durationMs !== undefined && display.status !== 'running' && <span>{formatDuration(node.durationMs)}</span>}
        {node.costUsd !== undefined && <span>{formatUsd(node.costUsd)}</span>}
        {node.turns !== undefined && <span class="fnt">{node.turns}t</span>}
        {node.exitCode !== undefined && <span class={node.exitCode === 0 ? 'fnt' : ''} style={node.exitCode === 0 ? {} : { color: 'var(--fl)' }}>exit {node.exitCode}</span>}
        {(display.status === 'pending' || display.status === 'skipped') && <span class="fnt">{display.word}</span>}
      </span>
    </button>
  );
}
