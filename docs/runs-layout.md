# Run storage layout (`formatVersion` 4)

Every run lives in its own folder, `runs/<id>/`. This layout is a **client contract**: any client
(the CLI, a UI, a dyffle exporter, a script) may read it without going through the engine. The
engine's `RunStore` (`packages/engine/src/store/run-store.ts`) is its only writer.

A change to this layout bumps `formatVersion` (in `run.json`, `RUN_FORMAT_VERSION` in
`run/run.ts`) and updates this document. The engine refuses to read a run with a version it doesn't
know, and clients should do the same.

The engine writes version 4 and still reads versions 1, 2 and 3. What v4 changed: each
extra-context text has its own `note-<n>.md` instead of one shared `note.md` per run, and an
extra-context entry may have a `target`. A v3 or v2 run reads with every entry run-wide (no
`target`), and the texts of one run that shared its `note.md` read as one text entry (the texts
joined by the `---` separator they had in the file). A v2 or v3 run the engine writes back as it is
(orphan recovery, or a cancel of a paused v3 run) keeps its `extraContext` as stored. A paused v3 run
that is resumed is written as v4 with its texts as they read: one entry whose `path` is still the
shared `note.md`, so a v4 text's `path` is `note-<n>.md` or, in a resumed v3 run, `note.md`. What v3 added: the run status `paused` with
the `run.json` fields `pausedBefore` and `pausedAt`, the `pause-request.json` file and the events
`PauseRequested`, `PauseCancelled`, `RunPaused` and `RunResumed`; a v2 run otherwise reads as it is,
keeping its `mode` (it simply never paused). A v1 run reads without extra context
(`extraContext: []`), and a v1 rerun reads as `mode: reforge`. What v2 added: the
`extra-context/` folder and the `run.json` fields `mode` and `extraContext`. Patch mode added only
optional fields (`patchedFrom`, `replayed` and `resolvedConflicts` in `status.json`, the fingerprint
component `basis`, the `Replayed` event and `StepStarted.patch`), so it is still version 2: a reader
that doesn't know them can ignore them. The same goes for `owner` in `run.json`. Repo context
added only the fingerprint component `repoContext` and the optional `status.json` field `repos`, so
it is still version 4; a node without `repos` (an older run) just doesn't say which repos it got
context for. Step warnings added only optional fields (`warnings` in `status.json`, `stepWarnings`
in `run.json`), `Warning.source` and a `run.log` line, so it is still version 4: a run without them
has no step warnings.

## Run id

`<slug>-YYYYMMDD-HHMM-xxx`: the scoping doc's slug, the local start time to the minute and 3 random
hex characters, e.g. `checkout-v2-20261230-1412-a3f`. The slug is the doc's file name without its
extension (the first required file input, else the first file input), accents stripped, lowercase,
every run of other characters one `-`, at most 32 characters. A run without a file input, or whose
doc name leaves no slug, gets the old format `YYYYMMDD-HHMM-xxx` (`20261223-1412-a3f`); both formats
are valid run ids. An id uses only `a-z`, `0-9` and single dashes, and its last three dash-separated
parts are always the date, time and hex. Ids don't sort in time order: to order runs, use
`startedAt` in `run.json`.

## The run folder

```
runs/<id>/
  run.json             the run record
  refs.json            branch state per repo
  pause-request.json   only while a pause is requested (below)
  claim.json           only while a resume or a cancel takes a paused run up (below)
  events.jsonl         every event, one JSON object per line
  run.log              a plain, human-readable log
  pipeline/            snapshot of the pipeline and the files it references
    pipeline.yaml
    <project-relative path of each referenced file>
  inputs/              copies of file inputs: <name><ext>
  extra-context/       the user's extra context (reruns), one folder per run that added entries
    <run-id>/
      note-<n>.md      each text that run added, numbered from 1 (v2 and v3: one `note.md` for all)
      <file name>      copies of the files that run added
  steps/               one folder per node (see below)
  workspace/
    <repo>/            a git worktree per repo, on the run's branches
```

- **`pipeline/`** holds the pipeline file as `pipeline.yaml` plus each referenced file (agent
  `instructions` and `file:` context sources) at its path relative to the project root, e.g.
  `pipeline/context/scope.md`. Steps read instructions and `file:` context from this snapshot, and
  `limnos rerun --snapshot` loads the pipeline from it.
- **`inputs/`**: a file input is copied to `inputs/<name><ext>` (the source's extension), e.g.
  `inputs/scope.md`. A text input is not copied: its value lives in `run.json`, and it is written
  to `context/input-<name>.txt` of each node that uses it as context.
- **`extra-context/`** holds the extra context the user gave a rerun (`limnos rerun
  --context-text/--context-file`), including the entries the run inherited from its parent. Each
  run that added entries has a folder named by its id: each of its texts goes into its own
  `note-<n>.md` (`note-1.md`, `note-2.md`, … in the order the run added them), its files are copied
  under their names (a clash, also with a `note-<n>.md`, gets a number prefix, `2-notes.md`). Inherited entries are copied from the
  parent, so a run folder is complete on its own. The folder is written when the run is created
  and never changed after.
- **`workspace/<repo>/`** is a worktree of the source repo. The source checkout is never touched.

## Writes

- JSON files (`run.json`, `refs.json`, `status.json`) are written atomically: to a temp file in
  the same folder (`<file>.<pid>.<random>.tmp`), then renamed. A reader never sees half a file;
  ignore stray `*.tmp` files.
- `events.jsonl`, `run.log`, `transcript.jsonl` and the `*.log` files are append-only.
- State is written on every change, so a crashed or still-running run is readable. A run whose
  process died stays `running` until an engine recovers it (`recoverOrphanedRuns`, which `limnos ui`
  calls at start). An engine ends a run as orphaned when its `owner` ran on this host and that pid
  no longer exists, or, for a run without an `owner`, when neither `events.jsonl` nor `run.json`
  has changed for an hour. Such a run is ended as a cancel ends it: the nodes that were running
  get `failed` with `error: "the run's process ended before it finished"`, the pending ones
  `skipped`, the run `failed` with the same error and `finishedAt` at its last write.
  `events.jsonl` gets a `StepFailed` per failed node and a `RunFailed`, numbered after its last
  event. A run whose owner is alive, or ran on another host, is never touched.

## Pausing: `pause-request.json`

Any process may ask a running run to pause by writing `pause-request.json` (`{ "requestedAt":
<ISO> }`) in its folder, and withdraw the request by removing it (`limnos pause` / the UI's Pause
do this through the engine). The process that executes the run reads it before each node that
would execute, and about once a second while a node runs, and publishes `PauseRequested` (and
`PauseCancelled` when it disappears again): only the executing process writes `events.jsonl`.

- The node that runs when the request comes finishes normally, commit and outputs included. The
  run then stops before the next node that would execute: a top-level step, or inside a stack the
  next sub-step (of the same slice or the next one), which is the finest point where everything
  before it is committed. It never pauses before a reused node (a rerun's nodes before its point).
- The paused run gets `status: paused`, `pausedBefore` (the node it resumes with, storage form) and
  `pausedAt`; its remaining nodes stay `pending`. A stack paused half-way is `pending` again, with
  its finished sub-nodes `succeeded`. Then `RunPaused` is published and the request file removed.
- A run that has nothing left to execute (the request came during its last step, or after its
  `to` step) finishes normally; a cancel wins over a pending request. Either way the file is removed.
- A request may name a target: `{ "requestedAt": <ISO>, "after": "<step>[:<slice>]" }`, the
  canonical user form (`plan`, `build:02-api`). The run writes it when it is created with
  `pauseAfter` (`limnos run|rerun --pause-after`, the UI's Pause after); the engine checked it
  first (a top-level step or a stack's slice, never a sub-step, not after `to`, in a rerun not
  before the point). `PauseRequested` then carries `after`. A targeted request doesn't pause the
  run at the next node: it pauses once the named node has finished (a step, a whole stack, or
  for `step:slice` that slice's last sub-node), before the next node that would execute, exactly
  as above. When the stack's slice list turns out not to contain the slice, a `Warning` is
  published and the run pauses before the stack's first slice that runs. A plain request
  (`limnos pause`, the UI's Pause now) replaces a pending target and publishes `PauseRequested`
  without `after`; withdrawing removes either. When the run ends before the target (it failed,
  was cancelled, or the target was its last node) it simply ends and the file is removed.
- A paused run is not orphaned: recovery only ends `running` runs.
- Resuming (`resumeRun`, from any process) continues the run in place: `status` back to `running`,
  `pausedBefore`/`pausedAt` removed, `owner` set to the resuming process, `RunResumed` published
  with the next `seq`, and the walk goes on from the next pending node with the run's own
  `pipeline/` snapshot, its worktrees and the branches in `refs.json`. `durationMs` leaves out the
  time spent paused.
- A request file left over from before the pause (one that came too late to be acted on) is
  removed when the run resumes, so it doesn't pause the run again before its first node.
- The resume takes up the workspace (checks out the branches in `refs.json`) before it writes
  anything. When that fails (a run branch was deleted, a worktree is gone) the resume is refused
  with `run-setup-failed` and the run stays `paused`, untouched, to be fixed and resumed again.
- Cancelling a paused run (`cancelRun`, from any process: `limnos cancel`, the UI's Cancel run)
  ends it as a cancel ends a running run: its `pending` nodes become `skipped`, the run `failed`
  with `error: "the run was cancelled"`, `pausedBefore`/`pausedAt` removed, `durationMs` the time
  it executed, and `RunFailed` published with the next `seq`. A running run is cancelled only by
  the process that executes it.

### Taking up a paused run: `claim.json`

A resume and a cancel each hold the run's claim from reading `run.json` until they have written
its new status, so of two at the same time (two terminals, a terminal and the UI, a double click)
exactly one acts; the other is refused with `invalid-run-state`. The claim is `claim.json` (`{
"pid": <n>, "host": <name>, "claimedAt": <ISO> }`), created exclusively (it fails when the file
exists) and removed as soon as the status is written, so it lives for seconds. A claim whose
process on the same host is gone, or one older than 5 minutes, is stale and taken over. Clients
only read it, if at all: a run with a `claim.json` is being taken up right now.

## `run.json`

| Field | Type | Meaning |
|---|---|---|
| `formatVersion` | number | `4` |
| `id` | string | The run id |
| `pipeline` | string | The pipeline's `name` |
| `pipelineFile` | string | Absolute path of the pipeline file the run started from (the snapshot is in `pipeline/`) |
| `inputs` | object | Input values by name: `{ type: 'text', value }` or `{ type: 'file', source, path }` (`source` = where the value came from, `path` = its copy in `inputs/`) |
| `repos` | object | Repo bindings by name (below) |
| `parent` | string? | Reruns: the parent run's id |
| `from` | string? | Reruns: the rerun point in user form, e.g. `build:03` |
| `mode` | `reforge` \| `patch`? | Reruns: how the nodes from the point run again (`reforge`: from scratch) |
| `extraContext` | array | The user's extra context, inherited entries first (below); `[]` for none |
| `to` | string? | The step the run stops after |
| `status` | `running` \| `paused` \| `succeeded` \| `failed` | `paused`: stopped between nodes at the user's request (see Pausing) |
| `startedAt`, `finishedAt` | ISO string | `finishedAt` once finished |
| `durationMs` | number? | Once finished, or while paused: how long the run executed, time spent paused not counted |
| `pausedBefore` | string? | `paused`: the node it resumes with, storage form (`write-b`, `build/02-api/check`) |
| `pausedAt` | ISO string? | `paused`: when it paused |
| `costUsd` | number | Total agent cost of the nodes this run executed (reused nodes count 0) |
| `tokens` | `{ input, output }` | Token totals, same rule |
| `error` | string? | Why the run failed; `the run was cancelled` after a cancel (Ctrl-C) |
| `warnings` | string[] | The engine's own warnings, e.g. reused steps whose fingerprint changed, inherited extra-context targets that match nothing. Never a step's own warnings |
| `stepWarnings` | `{ path, message }[]`? | The steps' own warnings in the order they were given, each with its node's storage path; a reused node's warnings are included. Absent when there are none |
| `owner` | `{ pid, host }`? | The process that executes the run (its pid, and `os.hostname()`); absent in runs written before it was recorded |

An extra context entry (`extraContext[]`), in the order the agent gets them:

| Field | Meaning |
|---|---|
| `kind` | `text` or `file` |
| `addedBy` | The id of the run that added the entry (this run, or an ancestor for an inherited one) |
| `note` | `text`: the text |
| `source` | `file`: absolute path of the file the user first gave, or `upload:<name>` for a file uploaded through a client (the UI) whose staged copy is gone |
| `path` | Absolute path of the entry's file in `extra-context/<addedBy>/` (`note-<n>.md` for a text) |
| `target` | `{ step, slice?, subStep? }`? What the entry is for: a top-level step (a stack step stands for all its nodes), a slice of a stack by its slice **id** (never its index, so the target survives a regenerated slice list), or a sub-step of a slice. Absent: the whole run. Inherited entries keep their target |

Only agent nodes that run again in the rerun get entries, each as a context path, and each node
only the entries meant for it, in this order and with these labels (`<target>` in user form with
the slice id, e.g. `build:auth-api/implement`; a file's label ends in `: <file name>`):

| Which entries | Label |
|---|---|
| Without a target | `Additional context from the user for rerun <addedBy>` |
| Whose target contains the node (the node itself, its slice or its stack step) | `Additional context from the user for this step (<target>), rerun <addedBy>` |
| Whose target is an earlier slice of the node's stack | `Fixed in the previous PR: <target> (<slice title>), rerun <addedBy>` |
| Whose target is any other earlier node or step | `Fixed in an earlier step: <target>, rerun <addedBy>` |

Entries whose target comes later in the run, or matches nothing in its pipeline and slice lists,
are left out; an inherited target that matches nothing is recorded in `warnings`. A node knows the
slice list of its own stack and of every stack whose slicer has finished, so a node after a stack
leaves out an entry for a slice the regenerated list no longer has; the stack records that in
`warnings` once it reads its list. A rerun refuses a new target that names a slice (or a slice's
sub-step) of a stack whose slicer runs again, since its slice list is written anew; the stack step
itself or the whole run can be targeted. Reused nodes
never get extra context.

A repo binding (`repos.<name>`):

| Field | Meaning |
|---|---|
| `name` | The repo name (the pipeline's `type: git` input) |
| `path` | Absolute path of the source repo |
| `base` | The ref the run started from, as given: the run's base override for this repo (`limnos run --base`, the New run form), else the pipeline's `base`. Any ref git resolves (a branch, `origin/x`, a tag, a SHA), recorded as typed and never resolved again |
| `baseSha` | The commit the run started from: what `base` resolved to when the run was created. Reruns, PRs and dyffle work from this SHA; a rerun keeps its parent's `base` and `baseSha` |
| `worktree` | Absolute path of `workspace/<name>/` |
| `branch` | The run branch, `limnos/<run-id>/run` |

## `refs.json`

Branch state keyed by repo name. A repo has a slice entry only for the slices that applied to it.

```json
{
  "backend": {
    "branch": "limnos/20261223-1412-a3f/run",
    "sha": "<run branch tip>",
    "slices": {
      "01-auth-api": { "branch": "limnos/20261223-1412-a3f/01-auth-api", "sha": "<tip>" }
    }
  }
}
```

## Nodes: `steps/`

A node is one top-level step, or one sub-step of one slice of a stack. Its folder is
`steps/<storage path>/`:

| Node | Storage path | Folder |
|---|---|---|
| Agent or command step | `scope` | `steps/scope/` |
| Stack step | `build` | `steps/build/` (only `status.json`) |
| Sub-step of a slice | `build/02-auth-api/implement` | `steps/build/02-auth-api/implement/` |

The **slice key** is the 1-based slice index, zero-padded to at least 2 digits (more when the list
has 100 or more slices: `007-x` of 100), a dash, and the slice id: `02-auth-api`. A slice folder
(`steps/build/02-auth-api/`) has no `status.json`; only its sub-steps do.

A node folder holds:

| Entry | Who | Content |
|---|---|---|
| `status.json` | all | The node's state (below) |
| `out/` | agent, command | Declared outputs at their `file` paths; agents also `out/summary.md` (the final message, the `summary` output) |
| `context/` | agent | Files the engine wrote for the context: `input-<name>.txt` (text inputs), `slice.json` (`slice: current`) |
| `transcript.jsonl` | agent | One JSON object per line: `{ "type": "message", "role": "assistant" \| "tool", "text" }` or `{ "type": "log", "stream": "stdout" \| "stderr", "text" }` |
| `stdout.log`, `stderr.log` | command | The process's raw output |

Other context sources are not copied: the agent gets the paths of the existing files (inputs
copies, earlier `out/` files, `pipeline/` files, files in `workspace/<repo>/`).

`context/slice.json` holds the slice's fields from the slice list (`id`, `title`, `description`,
and `repos`, `acceptance`, `dependsOn` when given) plus `index` (1-based), `total`, `key` (the slice
key) and `branch` (the slice branch name).

### `status.json`

| Field | Type | Meaning |
|---|---|---|
| `path` | string | Storage path, e.g. `build/02-auth-api/implement` |
| `kind` | `agent` \| `command` \| `stack` | |
| `status` | `pending` \| `running` \| `succeeded` \| `failed` \| `reused` \| `skipped` | |
| `order` | number | Position in the run; sort by it to list nodes in run order |
| `startedAt`, `finishedAt` | ISO string? | |
| `durationMs` | number? | |
| `costUsd` | number? | Agent; a stack sums its sub-nodes |
| `tokens` | `{ input, output, cacheRead?, cacheWrite? }`? | Agent; a stack sums `input` and `output` |
| `turns` | number? | Agent |
| `exitCode` | number? | Command |
| `outputs` | object | Absolute output paths by output name (a stack's is empty) |
| `commits` | object | The SHA each repo's branch ended at after this node, by repo name: the engine's commit, or the step's own commits it adopted |
| `fingerprint` | `{ hash, components }`? | sha256 of what determined the result; `components` has one hash each for `definition`, `settings`, `instructions`, `context` (the declared context), `repoContext` (the repo context the node got, [pipeline YAML](pipeline-yaml.md#context-sources-agent-steps); the hash of an empty list when it got none; fingerprints without it compare as empty), `inputs`, `extraContext` (the extra context the node got; the hash of an empty list when it got none; v1 fingerprints lack it and compare as empty) and `basis` (for a patched node the result it patched: the parent node's fingerprint and its commit range per repo; the hash of `null` for any other node, and fingerprints without it compare as that) |
| `error` | string? | Why it failed |
| `reusedFrom` | string? | Reused nodes: the run that executed it |
| `patchedFrom` | string? | Patched nodes (patch mode): the run whose result this node patched |
| `replayed` | object? | Patched nodes: the parent's commits it replayed onto the branch before it ran, by repo name, SHAs oldest first (the parent's SHAs; the new ones are on the branch) |
| `resolvedConflicts` | `{ repo, files }[]`? | Patched agent nodes: the replay conflicts it resolved, per repo the files that conflicted |
| `warnings` | string[]? | The step's own warnings (the `warn` tool, `$LIMNOS_WARNINGS`), in the order given: one line each, at most 300 characters, at most 10, no duplicates. A failed node keeps them, a reused node keeps its parent's, a patched or fresh node starts without. Not part of the fingerprint. Absent when there are none; a stack has none of its own |
| `repos` | string[]? | Agent nodes: the node's repos, whose repo context it was given: every repo of the run for a top-level node, inside a stack the repos its slice lists (all when it lists none). A reused node keeps its parent's. Absent on runs before repo context |

**`order`**: top-level steps get `0, 1, 2, …` (their index). A stack's sub-nodes get fractional
orders between the stack and the next step: with `n` = slices × sub-steps, the `k`-th sub-node
(1-based, slice by slice) gets `stackOrder + k / (n + 1)`.

All top-level nodes are written `pending` when the run is created, and all of a stack's sub-nodes
when the stack has read its slice list, so the whole tree is visible early. Nodes after a failure,
a cancel or `to` end as `skipped`.

A **reused** node (rerun) is a byte-for-byte copy of the parent's node folder (status, transcript,
logs, `out/`, `context/`) with `status: reused`, `reusedFrom`, its own `order`, and `outputs`
pointing into the new run. It keeps the parent's `fingerprint`.

A **patched** node (rerun in patch mode) runs again, starting from the parent's result: its own
commits are replayed first, then it gets its previous outputs and the extra context. Its folder is
a new node like any other, plus `patchedFrom`, `replayed` and, when the replay conflicted and the
agent resolved it, `resolvedConflicts`. A node the parent has no result for runs fresh and has none
of these fields.

## `events.jsonl`

Every event the run published, in order. Each line is one object with the envelope `runId`, `seq`
(1-based, per run) and `time` (ISO), plus `type` and its fields. `path` is a storage path.

| `type` | Fields |
|---|---|
| `RunStarted` | `pipeline`, `repos` (names), `parent?`, `from?`, `mode?` (`reforge` \| `patch`, reruns), `extraContext` (how many entries, inherited included) |
| `RunFinished` | `durationMs`, `costUsd` |
| `RunFailed` | `error`, `durationMs`, `path?` (the failed node) |
| `PauseRequested` | (none): a pause was requested; the run pauses before its next node |
| `PauseCancelled` | (none): the request was withdrawn before the run paused |
| `RunPaused` | `before` (the node it resumes with), `durationMs` (executed so far) |
| `RunResumed` | `before` (the node it continues from) |
| `StepStarted` | `path`, `kind`, `patch?` (`true` for a patched node) |
| `StepFinished` | `path`, `durationMs`, `outputs`, `costUsd?`, `turns?` |
| `StepFailed` | `path`, `error`, `durationMs` |
| `StepReused` | `path`, `from` (the run that executed it) |
| `SliceStarted` | `path` (`build/02-auth-api`), `title` |
| `SliceFinished` | `path`, `durationMs` |
| `SliceFailed` | `path`, `error` |
| `BranchCreated` | `repo`, `branch`, `sha`, `path?` (the slice) |
| `Committed` | `repo`, `branch`, `sha`, `message`, `path` |
| `Replayed` | `repo`, `branch`, `path`, `commits` (the parent's SHAs replayed), `tip?` (the new head, when it applied cleanly), `conflicted?` (the files, when the replay conflicted and was left in the worktree for the agent) |
| `Log` | `path`, `stream` (`stdout` \| `stderr`), `text` |
| `Message` | `path`, `role` (`assistant` \| `tool`), `text` |
| `Warning` | `message`, `path?`, `changed?` (fingerprint components that changed), `source?` (`step`: the node at `path` gave it itself; it is in its `warnings` and the run's `stepWarnings`. A reused node's warnings are published again after its `StepReused`. Absent for the engine's own warnings) |

State files are written before the matching event, so a client that reacts to an event can read
the new state.

## `run.log`

One line per event, `<ISO time> <text>`. `Log` and `Message` events are not in it (they are in the
node's files and `events.jsonl`).

| Event | Text |
|---|---|
| `RunStarted` | `run started: pipeline <name>, repos <a, b>` |
| `RunFinished` | `run succeeded in <ms> ms` |
| `RunFailed` | `run failed[ at <path>]: <error>` |
| `StepStarted` | `<path> started (<kind>)`, or `(<kind>, patch)` for a patched node |
| `StepFinished` | `<path> succeeded in <ms> ms` |
| `StepFailed` | `<path> failed: <error>` |
| `StepReused` | `<path> reused from <run-id>` |
| `SliceStarted` | `<path> slice started: <title>` |
| `SliceFinished` | `<path> slice succeeded in <ms> ms` |
| `SliceFailed` | `<path> slice failed: <error>` |
| `BranchCreated` | `<repo>: branch <branch> at <sha>` |
| `Committed` | `<repo>: <path> committed <sha> on <branch>` |
| `Replayed` | `<repo>: <path> replayed <n> commit(s) on <branch>, now at <sha>`, or `<repo>: <path> replay of <n> commit(s) conflicted in <files>; left for the agent` |
| `Warning` | `warning[ <path>]: <message>`; a step's own warning: `step warning <path>: <message>` |
