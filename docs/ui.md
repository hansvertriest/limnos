# UI: the browser app

`limnos ui` serves a single-page app from `packages/ui/static/`. It talks to the local server only
through the [UI HTTP API](ui-http-api.md). This page describes the app: its screens, how it is
built, and the rules its code keeps.

## Building and developing

```sh
npm run build                          # engine, ui (server + browser bundle), cli
npm run dev:browser -w @limnos/ui      # rebuild the bundle on change; reload the page
npx limnos ui --no-open                # serve it on http://127.0.0.1:4317/
npx limnos ui --host 0.0.0.0           # also serve it to the LAN (prints the URLs)
```

`--host` binds another address. A non-loopback one opens the UI to the LAN: the localhost guard then
also accepts the machine's non-internal IPv4 addresses, `os.hostname()` and `<hostname>.local` (with
the port) as `Host` and `Origin`, and refuses every other. There is no login, so anyone who can reach
it can start paid runs; the CLI prints a warning saying so.

The bundle is Preact with `@preact/signals`, bundled by esbuild (`packages/ui/scripts/build-browser.mjs`)
into `static/assets/main.js` and `main.css`. Nothing is loaded from a CDN.

## Screens and routes

Routes are hashes (`ui-router`), so a reload or a shared link opens the same screen and selection.

| Route | Screen |
|---|---|
| `#/runs?pipeline=` | Runs: live cards, pipeline chips, every run newest first |
| `#/run/<id>?node=&tab=` | Run view: header, timeline, detail of the selected node or slice |
| `#/run/<id>/rerun?from=&mode=` | Reforge / Patch form from a point (`build:02`), mode `reforge` or `patch` |
| `#/run/<id>/review?repo=&file=&sym=` | Review: the run's PR in `repo`, its file `file` and changed symbol `sym` (a dyffle node id) |
| `#/new?pipeline=` | New run |
| `#/validate?path=` | Validate |

### New run

Pipeline cards come from `GET /api/pipelines`; invalid ones link to Validate. Each declared input
gets a field by type: a file path or text value (`inputs.<name>`), or the path of a local clone for a
`git` input (`repos.<name>`, with its base branch shown). An input is required when it has no
default (a repo always, unless it has a default path). An optional **Stop after** sets `to`. The
form shows the equivalent `limnos run` line. **Start run** posts `POST /api/runs`. On success the
app opens the new run, which follows it live. A `422` puts each validation error under its field;
errors no field holds show above the button.

### Validate

The project's pipelines with a ✓ or the number of errors, plus a free path field. The right pane
validates the chosen path (`POST /api/validate`) and shows either every error (YAML path, code, file
when it is another one, `line:column`, message) or the valid pipeline's steps and inputs with
**Run this pipeline**. **Validate again** reloads both sides.

### Reforge / Patch

Opened from the run header (at the failed node, else the first step) or from a node's or slice's
split button (at that node's step or slice, with the mode preselected). A sub-step reruns from its
slice. The form has:

1. **Point**: the parent's steps and slices. Sub-steps are shown, not pickable.
2. **Mode**: Reforge (run again from scratch on restored branches) or Patch (start from the
   parent's result and implement the extra context in it).
3. **Extra context**: a note and attached files, uploaded as multipart. **Patch needs at least
   one new entry.** The form checks this before it asks for a preview or launches, and the engine
   enforces it too.
4. **Pipeline**: the parent's snapshot (default, `snapshot: true`), the current files, or another
   file (`pipeline`).
5. **Inputs**: overrides of file and text inputs, with the parent's values as placeholders. Repos
   always come from the parent.
6. **Stop after** (`to`): the steps from the point on.
7. **Preview**: `POST /api/runs/:id/rerun/preview` (the engine's `planRerun`) after every change,
   debounced (350 ms). An answer to an older request is dropped. It shows the reused nodes and
   the branch tips restored; the nodes forged again, or in a patch patched, run again, built fresh;
   the skipped ones; per repo the commits a patch replays; stacks whose slice list is made again;
   the extra context entries the rerun will carry (inherited and new); and the fingerprint warnings
   of reused nodes. While a new preview loads, the last one stays visible, dimmed.

The launch button posts `POST /api/runs/:id/rerun` and opens the new run. Validation errors from
the preview or the launch land on their field (`from`, `to`, `pipeline`, `inputs.<name>`,
`extraContext`).

### Review

A run's code is reviewed **per PR**: one per repo of the run, from the commit the run started at to
the top of its branches (see [Review (dyffle)](ui-http-api.md#review-dyffle)).

- **Entry.** The run header has a primary **Review changes ▸** (**Review so far ▸** while the run
  runs, a dimmed **No code changes** when no step committed) and a dyffle strip under the facts:
  changed symbols (or files, without checks), how many need a look, changes no test reaches, and
  whether you reviewed it. The header asks `GET /api/runs/:id/review` once per run status, which
  also starts dyffle's indexing in the background, and again every 3 s while a repo indexes. The
  runs list shows a badge per run (`not reviewed`, `in review 3/7`, `reviewed`) read from
  localStorage only, so the list never asks the server (asking would index every run).
- **Screen.** One tab per PR with its counts and a dot while files are unviewed. The change list is
  **grouped by file** by default, each file with its changed symbols; **by step** groups them under
  the node that made them (with **open step**), and **map** by dyffle module. The right pane shows
  the selected symbol (where it is, **made by `<step>` · open step**, its findings each with an
  **ask buddy** hook, its slice of the diff, prev / next over the list) or the selected file (its
  symbols and whole diff), else the PR's commits and the step of each. **Checks** shows the counts,
  the repo findings (new module dependencies, module and file cycles) and the flagged symbols.
- **Viewed.** A file's **Viewed** box clears its dot. Marks live in localStorage per run and repo
  (`limnos.review.viewed:<run>:<repo>`), each tied to a hash of the file's diff, so new commits on
  a file bring the dot back. There is no server storage.
- **Pinned line.** Clicking a diff line pins it as the context of the next question to the buddy
  (click again or **unpin** to drop it). It is kept in the review store, not in the URL.
- **States.** While checks index: a progress bar (`Indexing backend: 412 / 690 files`) and the plain
  diff is usable underneath; the store polls every 2 s (there is no push channel) and refetches the
  PR once its checks are in. A repo dyffle doesn't support (not NestJS or Vue), or whose analysis
  failed: the plain diff grouped by file with a note that checks are unavailable. A running run: the
  title is **Review so far**, the forging node shows as a live row, and the review polls every 5 s.
  No changes: why (no step committed to the repo, or the commits add up to nothing) and the steps
  that ran with their commit in that repo.
- **Phone.** The list and the pane stack: the list first, a file or symbol opens full width with
  **‹ Review** back.

**For the Review Buddy.** `review` in `services.ts` is the open `ReviewStore`. Its `context` signal
is the selection resolved against the loaded PR (`ReviewContext`: run id, repo, `PrSummary`, file,
symbol, pinned line, step labels); `pinLine` sets the line. The **ask buddy** buttons (on findings
and the pinned line) and **Rerun with fixes** are disabled placeholders until the buddy lands.

### Cancel

The run header's **Cancel run** is enabled only for runs this server started. The popover has a
**Force** box. Without it the current step is asked to stop. With it the step is killed at once,
like a second Ctrl-C in the CLI.

## Code layout (`packages/ui/src/browser/`)

| Folder | What lives there |
|---|---|
| `api/` | `ui-api-client`: one method per route, SSE with reconnect, the `online` signal, `ApiFailure` (`byField`, `onFields`) |
| `router/` | `ui-router`: hash codec and the `route` signal |
| `state/` | `run-view-store` / `RunViewReducer` (snapshot + events → run view state), `review-store` / `ReviewReducer` / `ReviewMarks` (PR reviews, selection, viewed marks), `rerun-form`, `new-run-form` |
| `presentation/` | `node-presentation`: display status, metal, marks and labels, preview actions included; `review-presentation`: change list groups, finding and checks wording, the summary strip and badge |
| `ui/` | the screens and their parts (Preact components) |

## Rules the browser code keeps

- **r21:** it never imports `@limnos/engine`. Types come from `src/contract/ui-api-contract.ts`
  (type-only re-exports), and the server is reached only through `ui-api-client`.
- **r22:** only the run-view store turns events into state, and only `node-presentation` decides
  how a status (or a preview action) looks.
- **r23:** Cancel only for runs this server owns.
- **r24:** the review's grouping, findings and checks wording come from `review-presentation`; the
  browser never computes symbols, findings or step attribution itself, it shows what the server sent.
- **r17:** the rerun preview always comes from `planRerun`. The browser never works out reuse,
  patches or warnings itself.

Form logic (building requests, the patch rule, mapping 422s to fields, debouncing) is plain
TypeScript in `state/` and has vitest tests next to it. The screens only render it.
