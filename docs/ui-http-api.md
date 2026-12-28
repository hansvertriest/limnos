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
  no file).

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
| `POST /runs` | `{ pipeline, inputs?, repos?, to? }` (pipeline path, inputs and repo paths relative to the project root) | `201 { runId }`, or `422`. The server owns the run. |
| `GET /runs?pipeline=&limit=` | | `RunSummary[]`, newest first |
| `GET /runs/:id` | | `RunView`: `{ run, nodes, refs, owned }`; `nodes` in run order, each a `StepRun` plus `label` |
| `GET /runs/:id/pipeline` | | The run's snapshot pipeline: `{ valid: true, pipeline }` or `{ valid: false, errors }` |
| `GET /runs/:id/extra-context` | | `ExtraContextItem[]` (inherited first, each with its text) |
| `GET /runs/:id/nodes/:path/output/:name` | | `{ name, text }` |
| `GET /runs/:id/nodes/:path/transcript` | | `TranscriptEntry[]` |
| `GET /runs/:id/nodes/:path/logs/stdout` (or `stderr`) | | `{ stream, text }`; `text` is `null` when the node wrote nothing there |
| `GET /runs/:id/nodes/:path/context` | | `{ label, path, text }[]`: the files the engine wrote into the node's `context/` folder (text inputs, the current slice) |
| `GET /runs/:id/review` | | `RunReview`: `{ runId, runStatus, partial, prs }`, one `PrSummary` per repo of the run (see [Review](#review-dyffle)) |
| `GET /runs/:id/review/:repo` | | `PrReview`: the full review of one repo's PR; `404` for a repo the run doesn't have |
| `POST /runs/:id/rerun/preview` | `RerunBody` | `200 RerunPreview` (from `planRerun`, nothing is created), or `422` |
| `POST /runs/:id/rerun` | `RerunBody` | `201 { runId }`, or `422`. The server owns the run. |
| `POST /runs/:id/cancel` | `{ force? }` (optional) | `202 { runId, cancelled: true, force }`, or `409` if this server doesn't own the run. `force: true` kills the current step at once, like a second Ctrl-C in the CLI |

### Rerun body

```json
{
  "from": "build:03",
  "mode": "patch",
  "snapshot": false,
  "pipeline": "pipelines/other.yaml",
  "inputs": { "scope": "docs/scope-v2.md" },
  "to": "report",
  "contextTexts": ["Use JWT, not sessions."],
  "contextFiles": ["notes/auth.md"]
}
```

Only `from` is required; `mode` is `reforge` (default) or `patch`. Send it as JSON, or as
`multipart/form-data` with that JSON in the `request` field and files to upload in `files`
(repeatable). Uploaded files are extra context like `contextFiles`: the server stages them in
`<project>/.limnos/ui-uploads/`, the engine copies them into the run's `extra-context/`, and the
server deletes the staged copies when the call returns. The run records an uploaded file's
`source` as `upload:<original name>` (the browser's file name, last segment only), not the staged
path, which no longer exists once the call has returned.

## Review (dyffle)

A run's **PR** in a repo runs from the commit the run started at (`repos.<name>.baseSha`) to the
top of the run's branches there (`headBranch` / `headSha`): the last slice branch in `refs.json`,
else the run branch, because after a stack every repo stays on the top of its stack. A run that is
still `running` is reviewed as far as it has committed, with `partial: true`; uncommitted work in
its worktree is not part of it.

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
| `failed` | dyffle could not analyse it (`message`); the plain diff stays |
| `unsupported` | not a NestJS or Vue project (no `@nestjs/core`, `@nestjs/common`, `vue` or `nuxt` in the root `package.json` at the head); a plain diff only |

The first request for a PR starts its analysis; analyses run one at a time, in a worker thread so
the server stays responsive. Each commit is indexed in a detached temporary worktree of the source
repo (removed afterwards, borrowing a `node_modules` from the run's worktree or the source repo
for types), so the run's own worktree is never read.

**Cache.** dyffle's indexes are kept in `<project>/.limnos/review-cache/`: `base-<sha>.json` is the
base index of a commit (built once per base commit, shared by every run that starts there) and
`change-<base>-<head>.json` the analysed PR. Both are keyed by commits, so they never go stale;
deleting the folder only costs a rebuild.

**Shapes** (all in the contract):

- `PrSummary`: `repo`, `base`, `baseSha`, `headBranch`, `headSha`, `partial`, `commits`, `files`,
  `additions`, `deletions`, `steps` (the nodes that committed in this repo), `checks`, and once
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

## Event streams (SSE)

Each frame's SSE `event` is its `type`, and its `data` the JSON frame. A `: ping` comment keeps an
idle stream open.

### `GET /api/runs/:id/events`

For a run **this server owns** (started from the UI):

1. `snapshot` `{ type, view: RunView, seq }`: the run as it is; its SSE `id` is `seq`, the last
   event the snapshot covers.
2. `event` `{ type, event: EngineEvent }` for every later event, with `event.seq` as the SSE `id`.
3. `end` `{ type, status }` after `RunFinished` or `RunFailed`; then the stream closes.

A client that reconnects with `Last-Event-ID: <seq>` (EventSource does this itself) gets no
snapshot, only the events after `<seq>`.

For any **other run** (started from a terminal, or already ended), the events live in another
process: the server polls the run every two seconds and sends a `snapshot` (with `seq: 0` and no SSE
id) whenever it changed, then `end` once the run is no longer running. There are no agent messages
for such a run while it runs.

An unknown run answers `404` instead of a stream.

### `GET /api/events`

`runs` `{ type, runs: RunSummary[] }`: the run list, first at once, then whenever a run this server
runs starts a run or step or ends, and when polling sees the list change.
