# UI HTTP API

The local server that `limnos ui` starts (`packages/ui`) offers its browser app a small JSON API
and Server-Sent Events. Every route makes one engine call (`@limnos/engine`); the server never
reads `runs/` itself. The TypeScript shapes are in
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
