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

# start a repo from another base than the pipeline's: any ref git resolves
npx limnos run pipelines/feature-from-scope.yaml \
  --input scope=path/to/scoping-doc.md \
  --repo frontend=../web --base frontend=origin/feature-x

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

**Pause** a run to stop it from going all the way while you change the pipeline:
`limnos pause <run-id>` (from any terminal, or the UI's Pause button) lets the current step finish,
commit and outputs included, then stops before the next step. Inside a stack it stops before the
next sub-step. The run is saved as `paused` with the rest `pending`. `list` and `show` say
`paused before <step>`, and `running, pausing` while a request is pending. `limnos pause <run-id>
--cancel` withdraws a request the run hasn't acted on. To pause at a chosen point instead, start
it with `--pause-after <step>[:<slice>]` (`run` and `rerun`): the run goes on until that step (or
that slice of a stack) has finished, then pauses before the next one. While it is pending, `list`
and `show` say `will pause after <step>`; `limnos pause <run-id>` pauses after the current step
instead and `--cancel` withdraws it. Then either:

- `limnos resume <run-id>` continues the same run in place (same id, worktrees and branches) from
  the next step and follows its progress like `run`. It works from any terminal, and after the
  process that started the run is gone.
- Or edit the pipeline and `limnos rerun <run-id> --from <next step>`: a paused run reruns like a
  failed one. A paused `run` exits 0.
- Or `limnos cancel <run-id>` (or the UI's Cancel run) ends it as cancelled, from any terminal:
  the pending steps are skipped and the run fails with "the run was cancelled". A running run is
  still cancelled where it runs (Ctrl-C, or the UI that started it).

Commands (`npx limnos --help`):

```
validate <pipeline> [--json]
run <pipeline> [--input k=v]... [--repo name=path]... [--base repo=ref]... [--to <step>] [--pause-after <step>[:<slice>]] [--quiet|--verbose]
rerun <run-id> --from <step>[:<slice>] [--snapshot | --pipeline <path> | --pipeline-dir <dir>] [--input k=v]... [--context-text <text>]... [--context-file <path>]... [--to <step>] [--pause-after <step>[:<slice>]] [--patch] [--dry-run [--json]] [--quiet|--verbose]
pause <run-id> [--cancel]
resume <run-id> [--quiet|--verbose]
cancel <run-id>
list [--pipeline <name>] [--limit N] [--json]
show <run-id> [--step <id>[:<slice>[/<sub-step>]]] [--repo <name>] [--transcript] [--json]
ui [--host <addr>] [--port N] [--no-open] [--whisper-url <url>] [--tts-url <url>] [--tts-model <model>] [--tts-voice <voice>] [--no-rundown] [--rundown-model <model>] [--notch]
notch [--port N]
```

## The UI

```sh
npm run build
npx limnos ui            # or: npm run ui
```

`limnos ui` starts a local server on `http://127.0.0.1:4317/` (the next free port if that one is
taken; `--port` picks another, `--port 0` any) and opens it in your browser (`--no-open` doesn't).
Like the other commands it uses the folder you start it in as the project root and `./runs/` for
runs, so it sees the same runs as `limnos list`. By default it only listens on 127.0.0.1 and refuses
requests from other web pages.

To open it from another device on your network, start it with `--host 0.0.0.0` (or one of your LAN
IPs). It then also answers to your machine's LAN IPv4 addresses, its hostname and `<hostname>.local`,
prints those URLs, and warns you: **anyone on the network can start paid agent runs**, as there is no
login. Requests with any other `Host` or `Origin` are still refused (no DNS rebinding, no cross-site
posts).

The Review Buddy can be talked to. Give `limnos ui` a speech-to-text server (a whisper.cpp
`whisper-server`) with `--whisper-url <url>` or `LIMNOS_WHISPER_URL`, and for spoken replies an
OpenAI-compatible TTS server (such as Kokoro-FastAPI) with `--tts-url <url>` or `LIMNOS_TTS_URL`:

```sh
npx limnos ui --whisper-url http://127.0.0.1:8080 --tts-url http://127.0.0.1:8880
```

`--tts-model <model>` (or `LIMNOS_TTS_MODEL`) and `--tts-voice <voice>` (or `LIMNOS_TTS_VOICE`) pick
the TTS server's model and voice; they default to Kokoro-FastAPI's `kokoro` and `af_heart`:

```sh
npx limnos ui --tts-url http://127.0.0.1:8880 --tts-voice bf_emma
```

A long reply isn't read out as written: the voice says a short spoken rundown of it (two to four
sentences, the gist first, what you need to decide last), written by Haiku through the same Claude
backend the buddy uses. Short, plain replies, fix cards and the closing summary are said as they are,
and the screen always keeps the full reply. `--no-rundown` reads every reply literally;
`--rundown-model <model>` (or `LIMNOS_RUNDOWN_MODEL`) picks another model:

```sh
npx limnos ui --tts-url http://127.0.0.1:8880 --rundown-model claude-haiku-4-5
```

Without a Whisper server the mic is off; without a TTS server replies stay text only. See
[Speech](docs/ui-http-api.md#speech).

Runs you start from the UI can be cancelled there; runs started from a terminal show up too (polled
every few seconds) but are cancelled with Ctrl-C in their own terminal. **Ctrl-C** on `limnos ui`
cancels the runs it started, then stops the server.

The UI does what the CLI does, on these screens (hash routes, so every screen and selection can be
linked and survives a reload):

- **Runs** (`#/runs`): live cards for running runs, a filter per pipeline, every run newest first.
- **Run view** (`#/run/<id>`): header (status, cost, repos, rerun lineage, extra context), the
  timeline of steps and slices, and the selected node's tabs: outputs, transcript, logs, context,
  commits and fingerprint. A running run updates live and the detail follows the running node until
  you click another. **Cancel run** (with an optional **Force**) for runs started from the UI.
- **New run** (`#/new`): pick a pipeline, fill its inputs (files and repos are paths relative to the
  project root), optionally stop after a step, start; you land on the live run.
- **Validate** (`#/validate`): any pipeline's errors with their YAML path and line:column, or its
  steps and inputs when it is valid.
- **Reforge / Patch** (`#/run/<id>/rerun`), from the run header or any node: the point, the mode,
  extra context (a note and uploaded files; Patch needs at least one), snapshot or current files,
  input overrides and `to`, with a live preview from the engine's `planRerun` (the same as
  `rerun --dry-run`): what is reused, what runs again or is patched, the branch tips restored, the
  commits replayed and any fingerprint warnings.

The browser app is described in [UI](docs/ui.md), its server API in
[UI HTTP API](docs/ui-http-api.md).

## Notch

On a Mac, the forge can also sit over the MacBook notch: a show-only pixel-art volcano with a lava
lip around the notch and the strata of each running run's steps in its ears. Hover it and it erupts
into a panel with a magma cone per run, its steps and slices, cost, commits and the newest agent
message. It never takes a click; on a Mac without a notch it draws a fake one at the top of the
screen.

```sh
npm run build && npm run build:notch   # once; build:notch needs the Command Line Tools (swift)
npx limnos notch                       # the notch on its own server, until Ctrl-C
npx limnos ui --notch                  # or next to the web UI, on the same server
```

`limnos notch [--port N]` starts the UI server without opening a browser and shows the notch over
it; Ctrl-C (or the shell quitting) stops both. `limnos ui --notch` does the same next to the browser
UI. Use it to see agent messages live for the runs you start from the UI, since a run started from
a terminal shows only its steps. Both say so and exit when `@limnos/notch` isn't installed, the
shell isn't built, or the machine isn't a Mac. See
[`packages/notch/README.md`](packages/notch/README.md).

## Docs

- [Pipeline YAML spec v1](docs/pipeline-yaml.md): every key, context, outputs, templates, branches
  and reruns.
- [Run storage layout](docs/runs-layout.md): the `runs/<id>/` contract clients read.
- [UI](docs/ui.md): the browser app: screens, how it is built and the rules it keeps.
- [UI HTTP API](docs/ui-http-api.md): the routes and event stream the UI server offers its browser app.
- [Pipeline library](pipelines/README.md): the pipelines in this repo and how to run them.
- [AGENTS.md](AGENTS.md): architecture, code style and conventions for contributors and agents.
