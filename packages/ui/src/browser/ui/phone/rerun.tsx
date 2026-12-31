import type { Pipeline, RunView } from '../../../contract/ui-api-contract';
import { api, router } from '../../services';
import { pointChoices } from '../../state/fix-rerun';
import { Skeleton, Ticked } from '../glyph';
import { FieldError } from '../new-run-screen';
import { RerunFields, useRerun } from '../rerun-screen';
import type { RerunProps } from '../rerun-screen';
import { pipelineOf, useRunPipeline } from '../run-data';
import { useResource } from '../use-resource';
import { PhoneScreen } from './phone-screen';
import { RunLabel } from './run-card';

const TITLE = 'Reforge or patch';

/** The full Reforge / Patch form on a phone: the point as a select, the form stacked, and launch in the bottom bar. */
export function PhoneRerun(props: RerunProps) {
  const view = useResource<RunView>(`run:${props.runId}`, () => api.getRun(props.runId));
  const pipelineResource = useRunPipeline(props.runId);
  if (view.kind === 'ready' && pipelineResource.kind !== 'loading') {
    return <Form {...props} view={view.value} pipeline={pipelineOf(pipelineResource)} />;
  }
  return (
    <PhoneScreen title={TITLE} subtitle={<RunLabel id={props.runId} />} onRetry={() => location.reload()}>
      {view.kind === 'error'
        ? (
          <div class="p-empty">
            <b>Can't open the run</b>
            <p>{view.message}</p>
            <a class="p-b" href={router.href({ screen: 'runs' })}>Back to Runs</a>
          </div>
        )
        : <Skeleton lines={8} />}
    </PhoneScreen>
  );
}

function Form({ view, pipeline, ...props }: RerunProps & { readonly view: RunView; readonly pipeline: Pipeline | undefined }) {
  const { form, draft, choosePoint, chooseMode, launch, inputs } = useRerun(props, view, pipeline);
  const errors = form.errors.value;
  const points = pointChoices(view.nodes);
  const verb = draft.mode === 'patch' ? 'Patch' : 'Reforge';
  return (
    <PhoneScreen
      title={TITLE}
      subtitle={<RunLabel id={props.runId} />}
      actions={<button type="button" class="p-b go grow" disabled={!form.canLaunch} onClick={() => void launch()}>{form.launching.value ? 'Starting…' : `${verb} from ${draft.from}`}</button>}
    >
      <form class="p-form" onSubmit={event => event.preventDefault()}>
        <div class="fld">
          <label class="l" for="p-from">1 · From <small>a step or a slice</small></label>
          <div>
            <select id="p-from" value={draft.from} onChange={event => choosePoint((event.target as HTMLSelectElement).value)}>
              {!points.some(choice => choice.point === draft.from) && <option value={draft.from}>{draft.from}</option>}
              {points.map(choice => <option key={choice.point} value={choice.point}>{choice.label}</option>)}
            </select>
            <FieldError errors={errors} field="from" />
          </div>
        </div>
        <RerunFields form={form} view={view} pipeline={pipeline} inputs={inputs} onMode={chooseMode} />
        {errors.general.map((message, i) => <div key={i} class="ferr"><Ticked text={message} /></div>)}
      </form>
    </PhoneScreen>
  );
}
