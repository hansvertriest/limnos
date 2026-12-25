# limnos

Limnos runs end-to-end agent pipelines defined in YAML: a scoping doc goes in, and each step (a
fresh Claude Agent SDK session or a shell command) runs in a fixed order, producing branches in your
repos and step outputs. The engine (`packages/engine`) is a client-agnostic library with a typed API,
an event stream and a documented run folder; the CLI is one thin client on top of it.

## Quick start

Node 22 or newer. Run `limnos` from the repo root: pipeline paths resolve against it, and runs go
to `./runs/`.

```sh
npm install && npm run build

# check a pipeline: schema and references, no execution
npx limnos validate pipelines/feature-from-scope.yaml

# run it: inputs with --input, repos (type: git inputs) with --repo
npx limnos run pipelines/feature-from-scope.yaml \
  --input scope=path/to/scoping-doc.md \
  --repo frontend=../web --repo backend=../api

npx limnos list                                   # runs, newest first
npx limnos show <run-id>                          # a run and its steps
npx limnos show <run-id> --step build:02/implement --transcript

# a new run that reuses <run-id> up to the point and runs again from there
npx limnos rerun <run-id> --from build:03
# …with extra context for the agent steps that run again
npx limnos rerun <run-id> --from build:03 --context-text "Use JWT, not sessions." --context-file notes.md
# …or only see what it would reuse, run and restore, without starting it
npx limnos rerun <run-id> --from build:03 --dry-run
# patch instead of starting over: each step from build:03 changes its earlier result
npx limnos rerun <run-id> --from build:03 --patch --context-text "Rename the endpoint to /sessions."
```

A **patch** (`--patch`) needs extra context that says what to change. Each node from the point
replays its own commits from the parent and then changes them; a later slice is restacked on the
patched one. When a replay conflicts, an agent step gets the conflicted files to resolve (its commit
is refused while conflict markers are left), and a command step fails. `show` marks patched nodes
with the commits they replayed and the conflicts they resolved. See
[Reruns](docs/pipeline-yaml.md#reruns).

Your checkouts are never touched: a run works in its own worktrees under `runs/<id>/workspace/`, on
branches `limnos/<run-id>/…`.

**Ctrl-C** during `run` or `rerun` cancels the run: the current step is stopped, the remaining steps
are marked skipped, the run is saved as `failed`, and `limnos` exits with 130. Rerun from the step
that was cut off to continue. A command that ignores the stop signal is killed after 5 seconds; a
second Ctrl-C kills it at once.

Commands (`npx limnos --help`):

```
validate <pipeline> [--json]
run <pipeline> [--input k=v]... [--repo name=path]... [--to <step>] [--quiet|--verbose]
rerun <run-id> --from <step>[:<slice>] [--snapshot | --pipeline <path>] [--input k=v]... [--context-text <text>]... [--context-file <path>]... [--to <step>] [--patch] [--dry-run [--json]] [--quiet|--verbose]
list [--pipeline <name>] [--limit N] [--json]
show <run-id> [--step <id>[:<slice>[/<sub-step>]]] [--repo <name>] [--transcript] [--json]
ui [--port N] [--no-open]
```

## The UI

```sh
npm run build
npx limnos ui            # or: npm run ui
```

`limnos ui` starts a local server on `http://127.0.0.1:4317/` (the next free port if that one is
taken; `--port` picks another, `--port 0` any) and opens it in your browser (`--no-open` doesn't).
Like the other commands it uses the folder you start it in as the project root and `./runs/` for
runs, so it sees the same runs as `limnos list`. It only listens on 127.0.0.1 and refuses requests
from other web pages.

Runs you start from the UI can be cancelled there; runs started from a terminal show up too (polled
every few seconds) but are cancelled with Ctrl-C in their own terminal. **Ctrl-C** on `limnos ui`
cancels the runs it started, then stops the server.

The browser app is still being built; for now the server answers its JSON API (see
[UI HTTP API](docs/ui-http-api.md)) and shows a placeholder page.

## Docs

- [Pipeline YAML spec v1](docs/pipeline-yaml.md): every key, context, outputs, templates, branches
  and reruns.
- [Run storage layout](docs/runs-layout.md): the `runs/<id>/` contract clients read.
- [UI HTTP API](docs/ui-http-api.md): the routes and event stream the UI server offers its browser app.
- [Pipeline library](pipelines/README.md): the pipelines in this repo and how to run them.
- [AGENTS.md](AGENTS.md): architecture, code style and conventions for contributors and agents.
