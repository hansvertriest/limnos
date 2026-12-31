# UI HTTP API

The local server that `limnos ui` starts (`packages/ui`) offers its browser app a small JSON API
and Server-Sent Events. Every route makes one engine call (`@limnos/engine`); the server never
reads `runs/` itself. The review routes also read the run's repos with git and run dyffle on them
(see [Review](#review-dyffle)). The TypeScript shapes are in
[`packages/ui/src/contract/ui-api-contract.ts`](../packages/ui/src/contract/ui-api-contract.ts);
where a route returns an engine type unchanged (`RunSummary`, `TranscriptEntry`, `RerunPreview`,
`ExtraContextItem`, …) see the engine's exported types.

It is a local, single-user API, not a public one: it may change together with the browser app,
which is described in [UI](ui.md).

## Access

- The server listens on `127.0.0.1`, unless `limnos ui --host <addr>` binds another address.
- **Localhost guard:** a request whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>`, or
  that carries an `Origin` other than `http://127.0.0.1:<port>` / `http://localhost:<port>`, gets
  `403`. That keeps other web pages (and DNS rebinding) from starting paid runs. With a non-loopback
  `--host`, the machine's non-internal IPv4 addresses, its hostname and `<hostname>.local` (each with
  the port) join the accepted set, for `Host` and `Origin` alike.
- Everything outside `/api` serves the static browser bundle (`index.html` for any path that names
  no file), including `/manifest.webmanifest` (`application/manifest+json`), the icons under
  `/icons/` and the offline shell's service worker at `/sw.js` (root scope). Every file goes out
  with `cache-control: no-cache`.

## Errors

| Status | Body | When |
|---|---|---|
| `400` | `{ "message" }` | Malformed request: bad JSON, a missing or mistyped field, a bad step-path in the URL |
| `403` | `{ "message" }` | The localhost guard refused it |
| `404` | `{ "message" }` | No such route, run, node or output |
| `405` | `{ "message" }` | Known route, other method |
| `409` | `{ "message" }` | Cancel of a run this server does not own (or that has ended) |
| `422` | `{ "errors": ValidationError[] }` | The engine refused the pipeline or request; each error has `code`, `message`, its YAML `path`, and for a YAML file `file`, `line` and `column` |
| `500` | `{ "message" }` | Anything unexpected |

## Nodes in URLs

A node is named by its **storage step-path**, URL-encoded as one segment:
`build/02-auth-api/implement` → `build%2F02-auth-api%2Fimplement`. A run view gives each node its
storage `path` and its user-form `label` (`build:02/implement`). A rerun's `from` is in user form
(`build:03`, `build:auth-api`), as on the CLI.

## Routes

All under `/api`.

| Method and path | Body | Answer |
|---|---|---|
| `GET /pipelines` | | `PipelineEntry[]`: every `pipelines/*.yaml` of the project, `{ path, valid, name?, description?, inputs, steps, errors }` (`steps`: the top-level `{ id, kind }` in order, empty when invalid) |
| `POST /validate` | `{ path }` | `200 PipelineEntry`, or `422` |
| `GET /repos/branches?path=` | | `RepoBranches` `{ path, current?, local, remote }`: the branches the repo at `path` offers as a base (`path` as the New run form holds it, relative to the project root like a start-run repo path; `path` in the answer is the repo's top level; `current` absent when HEAD is detached; `local` and `remote` (`origin/feature-x`) newest commit first, no `origin/HEAD`). `400` without `path`, `422` with the error on path `path` when it isn't a git repository. A suggestion list only: any ref git resolves is a valid base |
| `POST /runs` | `{ pipeline, inputs?, repos?, bases?, to?, pauseAfter? }` (pipeline path, inputs and repo paths relative to the project root; `bases` the base override per git input, by repo name, any ref git resolves, otherwise the pipeline's `base`; `pauseAfter` a top-level step or `step:slice` in user form, not after `to`) | `201 { runId }`, or `422` (an invalid target on path `pauseAfter`, a ref git can't resolve on `bases.<repo>`). The server owns the run, starting each repo's run branch from its base. With `pauseAfter` it pauses once that node has finished |
| `GET /runs?pipeline=&limit=` | | `RunSummary[]`, newest first |
| `GET /runs/:id` | | `RunView`: `{ run, nodes, refs, owned, pauseRequested, pauseAfter? }` (the pending pause request of a running run: `pauseRequested` for a plain one, Pause now, that pauses after the current step; `pauseAfter` for a target chosen at launch, canonical user form like `build:02-api`, with `pauseRequested: false`; both gone once it paused or ended); `nodes` in run order, each a `StepRun` plus `label` |
| `GET /runs/:id/pipeline` | | The run's snapshot pipeline: `{ valid: true, pipeline }` or `{ valid: false, errors }` |
| `GET /runs/:id/extra-context` | | `ShownExtraContextItem[]` (inherited first, each with its text; a file copy over the shown limit has `tooLarge` instead) |
| `GET /runs/:id/nodes/:path/output/:name` | | `NodeOutput` `{ name, text, type, hash }`, or `{ name, type, tooLarge }` for an output over the [shown limit](#files-too-large-to-show) (then no text or hash: it can't be viewed or commented): `type` is the output's type from the snapshot's output spec (`md`, `json`, `slices`, `text` for an untyped one, `summary` for an agent's final message), `hash` the sha-256 of its bytes (hex), the hash a viewed mark is set on |
| `GET /runs/:id/nodes/:path/transcript` | | `TranscriptEntry[]`, or `{ tooLarge }` when the transcript file is over the shown limit |
| `GET /runs/:id/nodes/:path/logs/stdout` (or `stderr`) | | `{ stream, text, tooLarge? }`; `text` is `null` when the node wrote nothing there, and when the log is `tooLarge` |
| `GET /runs/:id/nodes/:path/context` | | `{ label, path, text?, tooLarge? }[]`: the files the engine wrote into the node's `context/` folder (text inputs, the current slice); a file over the shown limit has `tooLarge` instead of `text`, and is streamed by its index in this list |
| `GET /runs/:id/nodes/:path/raw/output/:name` (or `raw/logs/:stream`, `raw/transcript`, `raw/context/:index`, `raw/instructions`) | | The file itself, streamed as `text/plain; charset=utf-8` (see [Files too large to show](#files-too-large-to-show)); `404` when the node has no such file |
| `GET /runs/:id/review?base=` | | `RunReview`: `{ runId, base, runStatus, partial, prs }`, one `PrSummary` per repo of the run (see [Review](#review-dyffle)), every PR against the review base `base` (`run` or `parent`; absent: the run's default). `400` for another value, `422` for `parent` when the run offers none (see [Review base](#review-base)) |
| `GET /runs/:id/review/:repo?base=` | | `PrReview`: the full review of one repo's PR against the review base, as above; `404` for a repo the run doesn't have |
| `GET /runs/:id/steps` | | `StepReviewList` `{ runId, entries, progress }`: the review's Steps group (see [Step review](#step-review)) |
| `GET /runs/:id/steps/:path` | | `StepProvenance`: how the node's outputs were made; `404` for a node the Steps group doesn't list |
| `GET /runs/:id/steps/:path/review` | | `OutputReview` `{ path, comments, overall, viewed }`: the user's review of the step's outputs |
| `POST /runs/:id/steps/:path/review/comments` | `{ output, line, text }` | `200 OutputReview` with the new line comment; `400` when the output takes no comments (only `md` and `summary` do), doesn't exist, or the line is out of range |
| `PATCH /runs/:id/steps/:path/review/comments/:cid` | `{ text }` | `200 OutputReview`; `400` for empty text or an unknown comment |
| `DELETE /runs/:id/steps/:path/review/comments/:cid` | | `200 OutputReview`; `400` for an unknown comment |
| `PUT /runs/:id/steps/:path/review/overall` | `{ text }` | `200 OutputReview` with the step's overall comment (`''` clears it) |
| `PUT /runs/:id/steps/:path/review/viewed` | `{ output, viewed }` | `200 OutputReview`; the mark is stamped with the output's current hash and drops when the output changes |
| `GET /runs/:id/review/:repo/buddy` | | `BuddyView`: the PR's Review Buddy conversation and fix list (see [Review Buddy](#review-buddy)) |
| `POST /runs/:id/review/:repo/buddy/start` | `{ base? }` | `200 BuddyView`; starts the greeting turn when the conversation is empty and no turn runs, else does nothing. `base` (`run` or `parent`, ignored for a step) is the review base the PR is shown against; it becomes the base the buddy reads the PR against, so the UI sends one on every switch. `400` for another value, `422` for a base the run doesn't offer |
| `POST /runs/:id/review/:repo/buddy/messages` | `{ text, context?, voice?, base? }` | `202 BuddyView` with the user's entry (`voice: true` when it was said, not typed); the reply streams on the buddy stream. `409` while a turn runs, `400` for empty text or a `base` that isn't `run` or `parent`, `422` for a base the run doesn't offer. Without `base` the PR is read against the base last shown |
| `POST /runs/:id/review/:repo/buddy/stop` | | `200 BuddyView` once the running turn (if any) has stopped |
| `POST /runs/:id/review/:repo/buddy/finish` | | `200 BuddyView` with `done: true`: Finish review, without the model. A running turn is stopped first, pending cards are declined, and a `done` entry (its summary says how many fixes) shows the whole fix list; an earlier `done` entry becomes a one-line note. The buddy's `finish_review` tool does the same. Already done: nothing changes |
| `POST /runs/:id/review/:repo/buddy/proposals/:pid` | `{ decision: 'log' \| 'decline' }` | `200 BuddyView`: Log fix or No change on a card; `409` when it is no longer pending |
| `PATCH /runs/:id/review/:repo/buddy/fixes/:fid` | `FixPatch` | `200 BuddyView`; `400` when the result isn't a valid fix |
| `DELETE /runs/:id/review/:repo/buddy/fixes/:fid` | | `200 BuddyView`; `404` for an unknown fix |
| `POST /runs/:id/review/:repo/buddy/fixes/:fid/save` | | `200 SavedFix` `{ file }`: Save to project file wrote a pipeline fix's change into the project's pipeline file (for `pipeline.yaml`) or `<project>/<target>`; `409` with the reason when it isn't a pipeline fix or the diff doesn't apply to that file as it is now |
| `GET /runs/:id/review/:repo/buddy/fixes.md` | | `200 FixesMarkdown` `{ markdown, file? }`: the fix list as `fixes.md` renders it, and that file's absolute path. The Rerun with fixes panel puts it in as extra context. |
| `GET /runs/:id/fixes` | | `200 RunFixes` `{ runId, markdown, file?, prs, suggestedPipeline? }`: every PR's fix list of the run in one markdown, a `## Repo <name>` section per repo with fixes and a line naming the reviews not finished yet; `file` is `.limnos/reviews/<run>/run-fixes.md`, written on each call; `repos` is each repo's `{ repo, fixes, done, started }`. What Rerun with fixes carries. With a logged pipeline fix in any PR's list, `suggestedPipeline` is `{ dir, fixes, steps, diff, error? }`: every pipeline fix applied to the run's snapshot, in PR order, written to `dir` (`.limnos/reviews/<run>/suggested-pipeline/`, rebuilt only when the run's pipeline fixes changed, in a staging folder renamed into place, one build per run at a time; removed when the build fails); `steps` the top-level steps the fixes concern; `diff` every changed file against the snapshot; `error` why it couldn't be built (a fix that no longer applies, an invalid result, an unreadable pipeline), and then `dir` is not usable |
| `GET /speech` | | `SpeechStatus`: `{ transcribe, speak, rundown }`, each true when its service is configured and answers; `rundown` never without `speak` (see [Speech](#speech)) |
| `POST /speech/transcribe` | the recording (`content-type: audio/wav`, `audio/webm`, `audio/ogg`, `audio/mpeg` or `audio/mp4`) | `200 { text }` (`''` when nothing was heard); `415` another type, `400` empty, `413` over 25 MB, `503` no Whisper, `502` Whisper failed |
| `POST /speech/speak` | `{ text }` (at most 4000 characters) | `200` the audio bytes (`content-type` from the TTS server, usually `audio/mpeg`); `400` bad or empty text, `503` no TTS, `502` it failed |
| `POST /speech/rundown` | `{ reply, asked?, earlier? }` (each at most 20000 characters) | `200` the reply's spoken rundown as a `text/plain` stream; `400` bad or empty body, `413` too large, `503` rundowns off or not available, `502` the model failed before any text (a failure part way cuts the connection) |
| `POST /runs/:id/rerun/preview` | `RerunBody` | `200 RerunPreview` (from `planRerun`, nothing is created), or `422`. `pipelineDir` (a folder laid out like a snapshot, relative to the project root, e.g. a suggested pipeline) excludes `snapshot` and `pipeline`, and goes with Reforge only: with `mode: patch` both rerun routes answer `422` (path `mode`) |
| `POST /runs/:id/rerun` | `RerunBody` | `201 { runId }`, or `422`. The server owns the run. |
| `POST /runs/:id/cancel` | `{ force? }` (optional) | `202 { runId, cancelled: true, force }`, or `409` if this server doesn't own the run. `force: true` kills the current step at once, like a second Ctrl-C in the CLI |
| `POST /runs/:id/pause` | `{ cancel? }` (optional) | `202 { runId, pauseRequested }`: the run pauses after its current step (wherever it runs: from the UI or a terminal) and becomes `paused`; `cancel: true` withdraws a request it hasn't acted on yet. `404` unknown run, `409` a run that isn't running |
| `POST /runs/:id/resume` | | `202 { runId }`: a paused run continues in place, on its own snapshot, and this server owns it from then on (it can cancel it). `404` unknown run, `409` a run that isn't paused, `422` a snapshot that doesn't load. To continue with an edited pipeline, Reforge from the `pausedBefore` node instead |

### Rerun body

```json
{
  "from": "build:03",
  "mode": "patch",
  "snapshot": false,
  "pipeline": "pipelines/other.yaml",
  "inputs": { "scope": "docs/scope-v2.md" },
  "to": "report",
  "pauseAfter": "build:04",
  "contextTexts": ["Use JWT, not sessions."],
  "contextFiles": ["notes/auth.md"]
}
```

Only `from` is required; `mode` is `reforge` (default) or `patch`. `pauseAfter` (`step[:slice]`) is
sent as written and checked by the engine: a node the rerun executes, at or after `from` and not
after `to`, else `422` on path `pauseAfter`. The preview answers with the accepted `pauseAfter` and
marks the row the run pauses after (`pausesAfter: true`). Send it as JSON, or as
`multipart/form-data` with that JSON in the `request` field and files to upload in `files`
(repeatable). Uploaded files are extra context like `contextFiles`: the server stages them in
`<project>/.limnos/ui-uploads/`, the engine copies them into the run's `extra-context/`, and the
server deletes the staged copies when the call returns. The run records an uploaded file's
`source` as `upload:<original name>` (the browser's file name, last segment only), not the staged
path, which no longer exists once the call has returned.

## Files too large to show

limnos shows a file as text only up to `MAX_SHOWN_BYTES` (1 MiB). The server `stat`s every file a
view reads first and never reads one over the limit into a response: the route answers
`tooLarge: { bytes, limit }` (its size and the limit, in bytes) where the text would be. This
holds for a node's outputs, logs, transcript and context files, a run's extra context file copies, the instructions in
`StepProvenance`, and the Steps group's outputs (`StepReviewList` marks such an output
`tooLarge`; it counts as not present in the outputs progress).

The view then offers **Open raw**: the raw routes stream the file as `text/plain; charset=utf-8`
(`Content-Disposition: inline`, `X-Content-Type-Options: nosniff`), for opening in a new tab. A
raw route finds the file by what names it (an output name, a log stream, an index in
`GET …/context`) among the recorded node's files, never by a path from the URL, so an encoded
`..%2F` or an unknown name answers `404` (`400` for a malformed node path).

## Review (dyffle)

A run's **PR** in a repo runs from the commit the run started at (`repos.<name>.baseSha`) to the
top of the run's branches there (`headBranch` / `headSha`): the last slice branch in `refs.json`,
else the run branch, because after a stack every repo stays on the top of its stack. A run that is
still `running` is reviewed as far as it has committed, with `partial: true`; uncommitted work in
its worktree is not part of it.

### Review base

A rerun's PRs can also be compared against its **parent run's result**. The review base is a view
parameter, `?base=run|parent`. It is never part of a PR's id, its stable key, its review folder, its
comments or its buddy log, so one set of comments and fixes serves both bases. A comment on a
removed line (`side: LEFT`) has a line number of the base's side, so it is stamped with the base
commit it was made against (`baseCommit`, in the stored review); under another base `review.json`
answers it with `outsideDiff: true`, the buddy reads it as made against another base, and a page
saving it back changes only its text. Head-side comments are the same under both bases. Viewed marks
are kept per file diff (dyffle stores each file's diff hash), so a file may need viewing under each
base.

- `run`: the run's own base, as above (a slice PR against slice n−1's head). The label is
  `vs <base ref>`, e.g. "vs main".
- `parent`: the direct parent's tip for the same repo, read from its `refs.json` SHA, never from the
  branch name. A slice PR is compared against the parent's slice **with the same slice id**,
  replayed onto what this run's slice sits on (its previous slice, or the run's base for the first):
  `git merge-tree --write-tree --merge-base <what the parent's slice sat on> <what this one sits on>
  <the parent's slice>`, wrapped in a commit with a fixed author and date (so the same SHAs give the
  same commit; no ref names it). A slice PR therefore shows only its own change against the parent's
  same slice, never an earlier slice's change again; when both sit on the same commit the parent's
  slice tip is the base as it is. `baseSha` is then that synthetic commit and `base` the parent's
  slice branch. Repo PRs (no slices) take the parent's run-branch tip directly. The
  label is "vs patch branch" when the parent was a patch rerun, "vs parent run" for a reforge. The
  parent's tip and the head are compared as two trees, not from their merge-base: a patch rerun's
  replayed commits have new SHAs, so a merge-base diff would show everything again. Attribution
  counts only the head's commits the parent's real tip doesn't hold, by change (patch-id), not SHA:
  a replayed commit is held, while one whose replay hit a conflict the agent resolved has a new
  patch and counts as unheld, so its step shows as changed against the parent.
- **Offer.** `RunReview.base` is `{ offered, default, shown, parent?: { id, mode } }`. `parent` is
  offered only for a rerun whose parent's record and refs can be read. The default is `parent` for a
  patch rerun and `run` otherwise; only the server decides it.
- **Per PR.** `PrSummary.resolvedBase` is `{ asked, used, sha, label, fallback? }`. When `parent`
  can't be used the PR falls back to `run`, with `fallback` set: `new-slice` (the parent has no
  slice with this id), `new-repo` (the parent has no such repo) or `parent-gone` (the parent's
  commit is no longer in the repository). One fallback keeps `used: 'parent'`: `parent-conflict`,
  when the parent's slice can't be replayed cleanly onto this run's previous slice; the PR is then
  compared with the parent's plain slice tip, which also holds the earlier slices' changes, and the
  screen notes "couldn't replay the parent's slice: vs parent's slice tip".
- Caches are keyed by the resolved base and head SHAs, so switching back and forth is served from
  cache. The viewer path carries the base as a segment (`/review-viewer/<token>/<run>/<pr>/<base>/`;
  a path without it answers `308` to the same page under the run's default base, an unknown base `404`),
  and so does the PR page's stream topic. The buddy's `start` and `messages` bodies take `base?`,
  and the buddy reads the PR against it; a switch adds a short note and the new diff to its next prompt.

**Which step made a change.** A node's `commits[repo]` is where that repo's branch stood after it,
and the run's branches are linear, so each node owns the commits after the previous node's tip up
to its own (a reused node owns its parent's commits, which the rerun restored). Commits past the
last recorded tip belong to the node that is running, or to none (`step: null`). Lines are tied to
those commits with `git blame` at the head (added lines) and `git blame --reverse` (removed
lines), which gives every hunk and symbol its `steps` (storage paths, in run order).

**Checks.** `checks.status` says how far dyffle is:

| `status` | Meaning |
|---|---|
| `indexing` | dyffle runs in the background; `progress` is `{ phase: 'queued' \| 'base' \| 'change', done?, total? }` (files indexed). The plain diff is there already: ask again to get the checks |
| `ready` | `counts` on the summary; `symbols` per file and `findings` in the review |
| `failed` | dyffle could not analyse it (`message`); the plain diff stays. A request 10 s after the failure starts it again (the wait doubles with each failure in a row, up to 5 min) |
| `unsupported` | not a NestJS or Vue project (no `@nestjs/core`, `@nestjs/common`, `vue` or `nuxt` in the root `package.json` at the head); a plain diff only |

The first request for a PR starts its analysis; analyses run one at a time, in a worker thread so
the server stays responsive. Each commit is indexed in a detached temporary worktree of the source
repo (removed afterwards, borrowing a `node_modules` from the run's worktree or the source repo
for types), so the run's own worktree is never read.

**Cache.** dyffle's indexes are kept in `<project>/.limnos/review-cache/dyffle-<version>.f<n>/`, a
folder per installed dyffle version and limnos review format (`REVIEW_FORMAT_VERSION`), so an
upgrade of either starts a fresh cache instead of reading indexes of an older shape (old folders can
be deleted). In it, `base-<sha>.json` is the base index of a commit (built once per base commit,
shared by every run that starts there) and `change-<base>-<head>.json` the analysed PR. Both are
keyed by commits, so they never go stale; deleting the folder only costs a rebuild.

**Worktrees.** dyffle indexes each commit in a detached temp worktree under
`<project>/.limnos/review-trees/limnos-review-<pid>-*`, removed when the analysis ends. The Review
Buddy reads the PR head in a detached worktree at a stable path,
`<project>/.limnos/review-checkouts/<repo>-<hash>/<head sha>`, so the Agent SDK can resume its session
after a restart (it keys sessions by working directory); a checkout still at its commit is reused,
and each source repo keeps its 3 most recently used heads. Closing the server stops the dyffle worker
and removes this server's trees; the buddy's checkouts stay. Starting it removes the trees of
servers that are no longer running, the `limnos-buddy-*` / `limnos-review-*` temp folders of older
versions (once an hour old), and `git worktree prune`s a repo before its first checkout.

**Shapes** (all in the contract):

- `PrSummary`: `repo`, `base`, `baseSha`, `headBranch`, `headSha`, `partial`, `commits`, `files`,
  `additions`, `deletions`, `steps` (the nodes that committed in this repo), `checks`, `resolvedBase`
  (see [Review base](#review-base)), and once
  ready `counts`: `{ symbols: { added, modified, removed }, brokenReferences, signatureChanges`
  (with callers outside the run)`, moduleDependencies` (new module deps plus new module and file
  cycles)`, affectedRoutes, untested, needsLook }`, where `needsLook` = broken references +
  signature changes with outside callers + new cycles.
- `PrReview`: `{ runId, runStatus, summary, steps, commits, files, findings }`.
  - `steps`: `ReviewStep { path, label, kind, status, sliceTitle?, commits }` for each node that
    committed, in run order.
  - `commits`: `ReviewCommit { sha, subject, step }`, oldest first.
  - `files`: `ReviewFile { path, oldPath?, status, binary, additions, deletions, steps, hunks,
    symbols, sections? }`, sorted by path. `hunks` is the whole file's diff; each `ReviewHunk` has
    `lines` (`{ t: '+' | '-' | ' ', text, o?, n? }`) and `steps`. `sections` are a `.vue` file's
    changed `<template>` / `<style>` blocks.
  - `symbols`: `ReviewSymbol { id, name, kind, parent?, module, status, range, route?, hunks,
    steps, findings }`: dyffle's changed nodes (`added` / `modified` / `removed`; a class and its
    changed members are both listed, the members with `parent`). `findings` are
    `broken-reference` (callers the run didn't change still use it), `signature` (`before`,
    `after`, `callersOutside`, `callersInRun`), `route` (an entry point it reaches, e.g.
    `GET /orders/:amount`, with the chain `via`), `tests` (`testFiles` that reach it) and
    `untested`; each has a `severity` (`warn`, `ok`, `info`).
  - `findings`: repo-level ones: `module-dependency` (`from`, `to`, `via`), `module-cycle`
    (`modules`), `file-cycle` (`files`), new in this PR.

## Review Buddy

Each PR (run + repo) has one **Review Buddy**: an Agent SDK session that talks the user through the
review and keeps the **fix list** they agree on. Every buddy route answers `404` for a run or repo
that doesn't exist.

**Turns.** One turn runs at a time per PR. `start` runs the greeting (a summary of the PR from the
review data) once; `messages` runs a turn for the user's text. The first turn of a session gets a
digest of the PR (summary, steps, files, symbols, findings) and of the run's pipeline (snapshot
paths, inputs, each step's kind, prompt or command, context, outputs, status and commits in the
PR); every message turn gets the user's
selection (`BuddyContext`: `file?`, `symbol?` (dyffle id), `line?` `{ side, line, t, text }`,
`finding?` in words), the current fix list, and what the user did in the UI since the last turn
(cards logged or declined, fixes edited or removed). Later turns resume the SDK session by id; when
it can't be resumed (another machine, a cleared cache) a fresh one gets a recap.

**Tools.** The buddy reads the PR's code at its head commit with `Read`, `Grep` and `Glob`, in a
detached temporary worktree of the source repo (never the run's worktree; removed when the server
stops), and the run's pipeline snapshot, input copies and node output folders (read-only, nothing
else of the run folder). It has tools of its own: `propose_fix` (a card), `propose_pipeline_fix` (a pipeline fix card: target,
step, unified diff), `log_fix` (only after the
user agreed in words), `finish_review`, `show_diff` (one file's hunks with their steps) and
`step_transcript` (one node's transcript by its address, trimmed to its last entries). It can't
write anything, and it never offers or starts a rerun.

**Fixes.** A proposal becomes a fix only through the card's **Log fix** (`decision: 'log'`) or
`log_fix`. A `ReviewFix` is `{ id, repo, file?, symbol?, line?, problem, fix, priority: 'must' |
'nice', steps, createdAt, updatedAt }`; `steps` (`{ path, label }`) are the nodes that made the
code it points at: the symbol's steps, else the hunk around `line`, else the file's. Ids (`f1`,
`f2`, …) are never reused. A `FixPatch` sets any of those fields; `file`, `symbol` and `line` set to
`null` are cleared, and a changed location finds the steps again.

**Pipeline fixes.** A fix with `kind: 'pipeline'` has no location and no steps; its `pipeline` is
`{ target, step, diff }`: `target` is `pipeline.yaml` or a file the pipeline references (as
written, e.g. `context/implement.md`), or a new file (`--- /dev/null`) that doesn't exist yet,
under a folder the pipeline already uses (the pipeline file's folder or a referenced file's). A
target is never outside the project or in a dot-folder (`.git/`, `.limnos/`); this is checked when
proposed, when the suggested pipeline is built and on Save to project file; `step` a step id (a
sub-step's own id included); `diff` a unified diff of `target` against the run's snapshot copy. It
is checked when proposed, when logged (card or `log_fix`) and when a `FixPatch` changes its
`pipeline` (`{ target?, step?, diff? }`): the diff must apply to the snapshot, the result must pass
the engine's loader and validator (`loadPipelineFolder` over a temporary copy), and the step must
exist. A refused Log fix answers `409` and puts the reason in the card's `error`.

**Done.** When the user says they're done, the buddy calls `finish_review`: pending cards are
declined, a `done` entry with its summary closes the conversation and `done` is `true`. A new
message reopens the review.

**Storage.** `<project>/.limnos/reviews/<run-id>/<repo>/` (both URL-encoded), next to the review
cache and outside the engine's `runs/` layout:

- `conversation.json`: `{ formatVersion: 1, sessionId?, entries: BuddyEntry[] }`.
- `fixes.json`: `{ formatVersion: 1, runId, repo, fixes: ReviewFix[], done, doneAt?, nextFix }`.
- `fixes.md`: the fix list as markdown, for a rerun's extra context: `# Fixes: <repo> (run <id>)`,
  a line saying whether the review is finished, then `## Must fix` and `## Nice to have`, each fix
  as `### <n>. <file:line> · <symbol>` (or `Whole PR`) with `- Problem:`, `- Fix:` and
  `- Made by:` (step labels and storage paths). `<n>` is the fix's place in the list. Pipeline
  fixes come last under `## Pipeline fixes`, as `### <n>. <target> · step <step> (<priority>)` with
  `- Problem:` and `- Change:`, and a line saying they are applied in the suggested pipeline, not
  in the code.

**Entries.** `BuddyEntry` is one of `user` (`text`, `context?`), `buddy` (`text`), `proposal`
(`draft: FixDraft`, `state: 'pending' | 'logged' | 'declined'`, `fixId?`), `note` (`text`, e.g.
"Logged fix #2") and `done` (`summary`). Every entry has an `id` and an `at` time. A `BuddyView` is
`{ runId, repo, status: 'idle' | 'thinking' | 'streaming' | 'error', error?, entries, fixes, done }`;
a reply still streaming is the last entry, with its text so far.

**A step's buddy.** Each listed step (run + node) has a buddy too, with the same routes under
`/runs/:id/steps/:path/buddy` (`:path` in storage form, URL-encoded): the subject key
`~steps/<path>` names it everywhere a PR's id does (the mux topic, the review folder
`<reviews>/<run-id>/~steps/<path>/`). Its `BuddyView` has `subject: { kind: 'step', path, label }`
and `pr`/`repo` `''`. Its `BuddyContext` can name an output (`output`, by name) and a line of its
source text (`line`, 1-based), or an output comment (`comment`, its id). Its fixes have `pr` and
`repo` `''`; a plain fix may point at an output and line, and pipeline fixes work as in a PR.

## Step review

`GET /runs/:id/steps` lists the nodes whose outputs can be reviewed, in run order: an agent node
always (its `summary`), a command node only when it declares outputs. A stack is one entry
`{ type: 'stack', path, label, status, slices }`, each slice `{ key, label, title?, nodes }`; a node
is `{ type: 'node', path, label, kind, status, outputs, fixes }`. Each output is `{ name, type,
exists, hash?, size?, viewed, comments }`: `viewed` holds only at the output's current hash.
`progress` `{ viewed, present }` counts the viewed outputs of those that exist; it never feeds the
PRs' reviewed badge.

The step's review is stored as `<reviews>/<run-id>/~steps/<path>/output-review.json`
(`formatVersion: 1`): line comments `{ id, output, line, text, createdAt, updatedAt }`, the overall
comment, and per output its viewed mark with the hash it was set on.

## Speech

The Review Buddy's voice. Both services are optional and run outside Limnos; the server only
passes requests on, so nothing goes to a cloud service unless you point it at one.

- **Speech to text**: a whisper.cpp `whisper-server`, set with `limnos ui --whisper-url <url>` or
  `LIMNOS_WHISPER_URL`. A recording goes to `POST <url>/inference` as multipart (`file`,
  `response_format=json`, `temperature=0`, `language=auto`, `suppress_nst=true`); a transcript of
  only non-speech tags (`[BLANK_AUDIO]`) counts as nothing heard.
- **Text to speech**: an OpenAI-compatible server (Kokoro-FastAPI, a Piper wrapper), set with
  `--tts-url <url>` or `LIMNOS_TTS_URL`. Text goes to `POST <url>/v1/audio/speech` as
  `{ model, voice, input, response_format: "mp3" }`; the model and voice come from `--tts-model` /
  `LIMNOS_TTS_MODEL` and `--tts-voice` / `LIMNOS_TTS_VOICE`, by default `kokoro` and `af_heart`.

- **Spoken rundown**: a long buddy reply is said as a short rundown, written by a small Claude model
  (`haiku` unless `--rundown-model` / `LIMNOS_RUNDOWN_MODEL` names another) through the Agent SDK, so
  it goes to the same Claude backend the buddy uses, with nothing the buddy didn't see: no tools, one
  turn, no saved session. It is on unless `limnos ui --no-rundown`, and only offered with a TTS
  server. The rewrite prompt lives only in `server/speech/spoken-rundown.ts`. The text streams a
  whole sentence at a time, and stops at about 700 characters at a sentence end (a word end when no
  sentence fits). When no text comes within 8 s, the model goes quiet for 4 s after it started, or
  the model fails, the rundown fails and the browser reads the reply literally; after
  a failure before any text, rundowns rest for a minute.

A flag wins over its variable. A service counts as available when any HTTP request to its URL gets
an answer; that is asked at most every 30 s, and again right after a failed request. The reason a
service failed is logged on the server, not sent to the browser. When the browser drops a
`speak` or `rundown` request (Stop), the request to the TTS server or the model is aborted too.

## Event streams (SSE)

Each frame's SSE `event` is its `type`, and its `data` the JSON frame. A `: ping` comment keeps an
idle stream open.

### `GET /api/stream`

The browser holds **one** stream per tab and follows every topic on it: a browser opens at most six
HTTP/1.1 connections to a host and every open stream holds one, so a stream per topic (run list,
run, buddy, dyffle page) ran out of connections with two or three tabs and stalled every API call.

Each topic is a `t` query parameter holding a JSON topic, 1 to 8 of them:

| topic | follows | frames (`event` / `data`) as on |
| --- | --- | --- |
| `{"kind":"runs"}` | the run list | `GET /api/events` |
| `{"kind":"run","runId":"…","after":12}` | one run; with `after`, only the events after that `seq` (a reconnect needs no snapshot) | `GET /api/runs/:id/events` |
| `{"kind":"buddy","runId":"…","pr":"app:2"}` | a review subject's Review Buddy: `pr` is its subject key, a PR's id (`app:2`) or a step's `~steps/<path>` (`~steps/build/02-auth-api/implement`) | `GET /api/runs/:id/review/:pr/buddy/events`, or `GET /api/runs/:id/steps/:path/buddy/events` for a step |
| `{"kind":"viewer","runId":"…","pr":"app:2","base":"parent"}` | what changes for the PR's dyffle page under that review base (`run` or `parent`; absent: the run's default): `status` (checks indexing), `views` (a new head), `review` (a saved review, under either base). A base the run doesn't offer is a topic not found (`closed` with `missing`) | the page's own `events` |

A topic's key is `runs`, `run:<runId>` or `<kind>:<runId>:<pr>`. The stream sends two SSE events:

- `frame` `{ type: 'frame', topic: <key>, event, data }`: one frame of that topic, `event` being
  its SSE event name on the single-topic stream;
- `closed` `{ type: 'closed', topic: <key>, missing }`: the topic has nothing more to send (a run
  that ended, after its `end` frame), or, with `missing: true`, it doesn't exist (an unknown run or
  PR). The stream stays open for the other topics.

There are no SSE ids: to change its topics, or after the stream dropped, the client opens a new
stream with the topics as they are then (a run with `after` set to the last `seq` it got), and
closes the old one. A request with no topics, more than 8, or one that isn't a topic answers
`400`.

The single-topic streams below stay for other clients. dyffle's page in the review frame doesn't
open its own `events` stream: the UI hands it the `viewer` topic's frames by `postMessage`.

### `GET /api/runs/:id/events`

For a run **this server owns** (started from the UI):

1. `snapshot` `{ type, view: RunView, seq }`: the run as it is; its SSE `id` is `seq`, the last
   event the snapshot covers.
2. `event` `{ type, event: EngineEvent }` for every later event, with `event.seq` as the SSE `id`.
3. `end` `{ type, status }` after `RunFinished` or `RunFailed`; then the stream closes.

A pause doesn't end the stream: after `RunPaused` the server polls the paused run (below), and when
it is resumed from this server, the stream follows it live again with a fresh `snapshot` and then
its events from `RunResumed` on.

A client that reconnects with `Last-Event-ID: <seq>` (EventSource does this itself) gets no
snapshot, only the events after `<seq>`.

For any **other run** (started from a terminal, or already ended), the events live in another
process: the server polls the run every two seconds and sends a `snapshot` (with `seq: 0` and no SSE
id) whenever it changed, then `end` once the run has ended (`succeeded` or `failed`; a `paused` run
keeps its stream open). There are no agent messages
for such a run while it runs.

An unknown run answers `404` instead of a stream.

### `GET /api/runs/:id/review/:repo/buddy/events` and `GET /api/runs/:id/steps/:path/buddy/events`

A PR's or a step's Review Buddy, live: `snapshot` `{ type, view: BuddyView }` first, then

- `entry` `{ type, entry }`: an entry added, or replaced by its `id` (a card logged or declined, a
  streamed reply finished);
- `delta` `{ type, entryId, text }`: reply text to append to that entry (a `buddy` entry to create
  when it isn't there yet). A tool call ends a reply, so a card lands between the text around it;
- `status` `{ type, status, error? }`;
- `fixes` `{ type, fixes, done }`: the whole fix list, after every change;
- `comments` `{ type, count, review? }`: the user saved their comments on the subject, `count` how
  many there are now; for a step, `review` is its whole `OutputReview` as saved (comments, overall,
  viewed), so another tab or device stays current.

The stream stays open until the client closes it; there are no SSE ids, so a reconnect starts with a
fresh snapshot. An unknown run, repo or step answers `404`.

### `GET /api/events`

`runs` `{ type, runs: RunSummary[] }`: the run list, first at once, then whenever a run this server
runs starts a run or step, ends, pauses or resumes, or gets or loses a pause request, and when
polling sees the list change.
