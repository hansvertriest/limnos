# UI: the browser app

`limnos ui` serves a single-page app from `packages/ui/static/`. It talks to the local server only
through the [UI HTTP API](ui-http-api.md). This page describes the app: its screens, how it is
built, and the rules its code keeps.

## Building and developing

```sh
npm run build                          # engine, ui (server + browser bundle), notch, cli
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

`startUiServer({ extraStaticDirs })` serves more folders at the root, in order, after the app's own
`static/` files and before the `index.html` fallback, behind the same localhost guard: the app's
files win a name clash, and nothing outside a folder is reachable. The notch (`@limnos/notch`) uses
it to serve its `notch.html` on the API's origin.

### Install as an app

The UI is a progressive web app: in Chrome or Edge use **Install Limnos** in the address bar (on
iOS Safari, Share → Add to Home Screen) to open it in its own window, with the volcano icon.

- `static/manifest.webmanifest` names it "Limnos — The Divine Forge", starts at `#/` and uses the
  basalt background; `index.html` links it with the favicon, the apple-touch icon and a
  `theme-color` per light and dark scheme.
- The icons live in `static/icons/` and are committed. They are drawn by
  `packages/ui/scripts/build-icons.mjs` (one SVG, rasterized by Playwright); rerun it after changing
  the drawing.
- `static/sw.js` is a small hand-written service worker (the `offline-shell` mechanic). It precaches
  the app shell (the page, the bundle, the manifest and the icons) and serves it **network first**,
  so a rebuilt bundle shows on the next reload and the cached copy only when the server is gone: the
  app then opens into its usual offline state. `/api/*` and the event streams are never cached.
  Bump `CACHE` in `sw.js` when the shell list changes; activate deletes older shell caches.
- `main.tsx` registers it after load, only in a secure context. `http://127.0.0.1` and `localhost`
  count; plain http on the LAN (`--host`) does not, so there the app runs without a worker (and
  can't be installed), silently.

## Screens and routes

Routes are hashes (`ui-router`), so a reload or a shared link opens the same screen and selection.

| Route | Screen |
|---|---|
| `#/` | Home, the forge: the ASCII volcano, the tagline, the runs in the fire, forged and cracked. An empty or unknown hash opens it too |
| `#/runs?pipeline=` | Runs: live cards, pipeline chips, every run newest first |
| `#/run/<id>?node=&tab=` | Run view: header, timeline, detail of the selected node or slice |
| `#/run/<id>/rerun?from=&mode=&fixes=` | Reforge / Patch form from a point (`build:02`), mode `reforge` or `patch`; `fixes=<repo>` fills the extra context with that PR's review fix list |
| `#/run/<id>/review?subject=&output=&view=&base=` | Review: the subject shown (a PR's id, or `~steps/<path>` with its `output`), a PR in dyffle's `view` (`diff` or `classic`), and the review base the user picked (`run` or `parent`; absent: the run's default) |
| `#/new?pipeline=` | New run |
| `#/validate?path=` | Validate |

### Home, the forge

The top nav's first item, **Forge**. An ASCII volcano (`volcano-scene`, drawn by `forge-volcano`) sits
above the tagline *The Divine Forge* and a tally of the three groups. A lava channel runs from the
volcano's foot down into the runs **In the fire**, all of them as wide cards with their progress and
an **Enter the forge →** button to the live run view. Below it, **Forged** (succeeded) and
**Cracked** (failed) list the 5 most recent runs each, then `+N more in Runs →` to `#/runs`.

- **Review** (a forged run) is a plain link to the run's review (`#/run/<id>/review`), which picks
  its own first subject (the first PR with changes, else the first step output).
  **See the crack** (a cracked run) opens the first failed agent or command node, on its Logs
  (command) or Transcript (agent). A run summary has no nodes, so a click fetches the run view
  (`GET /api/runs/:id`, the route the run screen loads) and picks the node with `crackTarget` in
  `node-presentation`. If that fetch fails, it opens the plain run; the href is the plain run too,
  for a new tab.
- **Live cards**, here and in Runs, are read again every 5 seconds while one of the two is open (and at
  once when it opens; `watchLive` on `RunsListStore`), a run is in the fire and the
  page is visible, so the steps done and the current step keep up (`RunsListStore`).
- The volcano shows the forge's state: it erupts in bursts, every few seconds while runs are in
  the fire (the channel flows then) and about half as often when nothing is running ("The fire is
  banked"). With no runs it lies dormant ("The forge is cold", **Light the forge →** to `#/new`).
  While loading it smoulders over skeletons ("Stoking the fire…"). Offline it goes grey and still,
  under the offline banner, with the last known runs dimmed. With reduced motion it is a still frame.

### On a phone

A narrow screen (up to 640 px), or a phone on its side, gets the app in its own frame. The switch is
one signal, `phone` in `services.ts` (`ui/phone/phone-media.ts`), mirrored as the class `#lm.phone`;
no other code or stylesheet asks for the width. `App` renders `PhoneShell` or the desktop's shell.

- **Frame** (`PhoneScreen`): a top bar, one scroller and a bottom bar in a column as tall as the
  screen, clear of the notch and the home bar. Content is at most 640 px wide.
- **Navigation.** The root screens have tabs at the bottom: Forge, Runs, New run and More (a sheet
  with the theme, Validate and the server's address). An opened run has **‹** to its parent
  (`parentOf` in `ui-router`), not to the last page. Each level is a page of its own (`levelKey`): a
  new one opens at the top, going back finds the page where it was left, also while its content still loads.
- **Sheets** have a history entry of their own while they are open, so the phone's back closes the sheet
  first (`SheetHistory` in `router/`). It goes with the sheet, however that closes; a link in a sheet takes
  its place. So one back from a screen a sheet led to is the screen under the sheet.
- **Offline** is a strip under the top bar with **Retry**, on every screen. What was loaded stays,
  dimmed, with its actions off.
- **Forge** and **Runs** show each run as a `RunCard`: name and tag, pipeline, steps done, the step
  running now, time, cost and a pending pause. A failed run's row names the step that failed and its
  error: the summary has neither, so the row reads the run once when it scrolls into view
  (`needDetail` on `RunsListStore`) and says "failed" until then. The Forge adds **Waiting for you**,
  the paused runs. Runs filters by status (chips) and by pipeline (a sheet; in the URL).
- **A run** (`#/run/<id>`) says first what matters: status, time, cost, progress, then the step it is
  on with the last thing its agent said, or the step that failed with its error (6 lines) and the end
  of its log: the last 5 lines of stderr, else of stdout; an agent's last 2 transcript lines. Then a
  pending pause with **Undo**, the steps' warnings and the review's summary. Below them the steps: a
  slice unfolds, a step opens. The slice the run is at starts open, and more than 3 reused steps in a
  row fold into one. The id, scope, tokens, branches, extra context, related runs and engine warnings
  are folded at the end. There are no time bars, branch strata or follow mode.
- **The run's actions** are in the bottom bar (`runActions` in `run-companion`), the rest under **⋯**:
  Reforge or patch, Copy id (over plain http too) and Cancel. A call that fails shows above the bar.
  Once a cancel is accepted, a strip says the step is being stopped until the run ends, Pause is gone and
  **⋯** offers Force cancel.

  | Run | Main | Next to it |
  |---|---|---|
  | Running | Review so far | Pause, or Pause now when it will pause after a chosen step |
  | Pausing, cancelling | Review so far | |
  | Paused | Resume | Review |
  | Failed, cancelled | Reforge…, from the step it stopped at | Review |
  | Succeeded | Review changes, or outputs | |

- **A step** (`#/run/<id>?node=`) is a screen of its own with the desktop's tabs, its tables as rows,
  the whole error and its warnings; **⋯** reforges or patches from it. A failed step opens at the end
  of its log (stderr when there is any). A link to a slice or a stack shows the steps in it. The phone
  never writes the running node into the URL, as the desktop does while it follows a run.
- **The review** (`#/run/<id>/review`) has two levels, and reads its subject from the URL, never from
  the store's first-subject fallback. The overview lists the PRs in stack order (files, lines, checks,
  fixes, finished or not, a base fallback note), then the step outputs with what you viewed; a stack's
  outputs unfold. The counts come from the run's fixes (`GET …/fixes`), and read as unknown until those are in. **Continue** opens the
  first PR with changes that isn't finished, then the first output not viewed yet. How many files you
  viewed in a PR isn't shown: only dyffle's page knows.
- **A PR** is dyffle's own page, unchanged, between two slim bars (`PhoneScreen` with `fill`). It stays
  loaded while a sheet opens, the phone turns or the PR list refreshes. The bottom bar has the previous
  and next PR, the Buddy with its fix count, and **⋯**: the review base, Diff view or Classic map (either
  loads the page anew, since dyffle's own link switches without telling Limnos), the checks, the
  branches and **Finish review**. Line comments are made in the Classic map: dyffle's Diff view has none.
- **A step output** is rendered as on the desktop. A tap on a line opens a sheet to comment on it, a tap
  on a comment to change or remove it; **Save and ask buddy** also sends it. What is typed
  stays when the sheet closes, until it is saved (`Drafts` in `state/drafts.ts`). A table of four columns or
  more scrolls inside itself. The bottom bar marks it viewed and leads to the next output.
- **The Buddy** is a sheet over the whole screen. The screens only follow their subject
  (`BuddyStore.follow`): opening the sheet, or sending a comment, is what starts an agent turn, and
  **Finish review** works without one. Return makes a new line; **Send** sends. While the field is empty
  the microphone is in its place: hold it to talk, or switch to hands-free under **⋯**. Closing the sheet
  ends the voice session. Over plain http on the LAN a browser offers no microphone, so the sheet says
  why instead (`voiceProblem`); the same without speech to text or when the browser refused it.
- **Rerun with fixes** is on the overview, on once the run has ended and any PR or step has a fix. It is
  the desktop panel's state in a sheet, without the command line; unfinished reviews are named, not in
  the way. Closing the sheet keeps the note, the point and the mode for as long as the overview is open.
- **New run**, **Validate** and **Reforge / Patch** are the desktop's forms stacked, with lists as
  selects, without the command line, and their button in the bottom bar.

`npm run check` holds every phone screen to 320, 360, 390 and 430 px and to a phone on its side
without sideways scroll, and the screens in its `TAP_SCREENS` to 44 px tap targets (28 px for a line of
an output; dyffle's page is its own). It also checks that opening a PR or an output sends no
`buddy/start`, and that dyffle's page survives a sheet.

### New run

Pipeline cards come from `GET /api/pipelines`; invalid ones link to Validate. Each declared input
gets a field by type: a file path or text value (`inputs.<name>`), or the path of a local clone for a
`git` input (`repos.<name>`). An input is required when it has no default (a repo always, unless it
has a default path). Each `git` input also has a **base** field (`bases.<name>`): it starts at the
pipeline's `base`, and any ref git resolves can be typed in, or picked from its suggestions: the
repo's local branches, then its remote-tracking ones, from `GET /api/repos/branches`, each with
Limnos's own run branches (`limnos/…`) last. The form asks
for them for the typed path (else the input's default) when the pipeline is picked, and again
about 300 ms after the path stops changing. A path that isn't a repo just has no suggestions;
starting the run reports it. Only a base that differs from the pipeline's is sent (as `bases`), and
it shows as `--base <repo>=<ref>` in the `limnos run` line. An optional **Stop after** sets `to`. The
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
- **Review base.** In a rerun's review, a run-wide toggle in the PR header switches every PR
  between the parent run's result and the run base: **vs patch branch** (or **vs parent run** when
  the parent was a reforge) and **vs main** (the repos' base ref, or **vs run base** when they start
  from different refs). It shows only when the server offers the parent base (`RunReview.base.offered`);
  a first run has none. Its options are links that write `base=` into the URL, and the URL is the
  source of truth: a reload keeps the choice, every picker and review link keeps it, and without it
  the server's default shows (the parent for a patch rerun). A stale `base=parent` that the run
  doesn't offer (`422`) falls back to the default and the URL is replaced. A PR that can't be
  compared against the parent shows why, in its header and on its picker row: **new in this run: vs
  main** (a new slice or repo), **parent's commit is gone: vs main**, or **couldn't replay the
  parent's slice: vs parent's slice tip** (a slice compared with the parent's plain slice tip,
  earlier slices' changes included). Against the parent a slice shows only its own change, not an
  earlier slice's again. Comments on new and unchanged lines and the
  buddy's conversation and fix list are the same under both bases; a comment on a removed line
  shows outside the diff under the base it wasn't made against. Viewed marks are kept per file
  diff, so a file may need viewing under each base. The buddy reads the PR against
  the base shown (see [Review base](ui-http-api.md#review-base)).
- **Phone.** Screens of its own: an overview, then one PR or output. See [On a phone](#on-a-phone).

**For the Review Buddy.** `review` in `services.ts` is the open `ReviewStore`. Its `context` signal
is the selection resolved against the loaded PR (`ReviewContext`: run id, repo, `PrSummary`, file,
symbol, pinned line, step labels); `pinLine` sets the line. The **ask buddy** buttons (on findings
and the pinned line) open the buddy about that selection. **Rerun with fixes** in the head is
described [below](#rerun-with-fixes).

### Review Buddy

An agent that goes over the open PR with you, one per PR (run + repo). It reads code with Read,
Grep and Glob only, and only inside its checkout of the PR head and the run's pipeline as it ran:
the snapshot folder (`pipeline.yaml` and the files it references), the run's input copies (the
scoping doc) and each node's output folder. A PreToolUse hook refuses any other path, through `..`
or a symlink too (`server/buddy/checkout-read-guard.ts`); the rest of the run folder (workspace,
events, transcripts) is never readable, a transcript comes through its `step_transcript` tool. It
has no write or shell tools.
- **Knows the pipeline.** Its first turn gets a digest of the pipeline (`server/buddy/run-pipeline.ts`,
  mechanic `buddy-pipeline-context`, read through the engine's `getRun`, `getRunPipeline` and
  `readTranscript`): the snapshot's paths, the run's inputs, and each step in order with its kind,
  prompt or command, instructions, context, outputs (with their paths), status and its commits in
  this PR. So it can say which step introduced a change and where in the pipeline an issue could
  have been caught (a prompt, an instructions or context file, a missing check, a review step). The
  greeting has one line on the pipeline and its steps. `buddy` in `services.ts` is the `BuddyStore`; the review screen opens it with the PR and it follows
`GET …/review/:repo/buddy/events` (see [Review Buddy](ui-http-api.md#review-buddy)).

- **Overlay.** A floating panel at the bottom right of the review. On a screen of at least 1280 px
  it is open when the review opens. It floats over the review as a card (border and shadow); the
  review always keeps the full width, and **Hide** gets the panel out of the way. On a narrower screen it starts collapsed as the **Buddy** button (with the fix count) and opens on a tap,
  **ask buddy**, or the rerun button sending you to the Fixes tab. The header shows a status dot and
  word (**ready**, **thinking…**, **answering…**, **error**, **offline**), **Stop** while a turn
  runs, and a **Hide** button that collapses it to the Buddy button. Open or hidden is then kept
  across PRs, so switching tabs doesn't pop it open again.
- **Chat tab.** The buddy greets with a summary of the PR (once per PR; the server decides). Replies
  stream in as Markdown. The composer shows **About:** the selection a message goes with (symbol or
  file, the pinned line, a finding asked about; **the whole PR** without one) and stores it with the
  message, so each user bubble says what it was about. Enter sends, Shift+Enter breaks the line; a
  message can't be sent while a turn runs.
- **Fix cards.** When the buddy proposes a fix it shows a card: priority (`must` / `nice`), where
  (file:line · symbol), the problem and the fix, with **Log fix** and **No change**. A logged card
  says which fix number it became; a declined one says **No change**. Logging a card is idempotent
  (pressing Log fix again, or the buddy logging it after you, answers the same fix), and the list
  refuses a fix it already has (same file, line, symbol and problem).
- **Pipeline fix cards.** When the root cause is in the pipeline, the buddy can propose a change to
  it (`propose_pipeline_fix`): the card is marked **pipeline**, names the file (`pipeline.yaml` or a
  context file it references) and the step, and shows the change as a diff against the run's
  snapshot. The server checks it when it is proposed and again on **Log fix**: the diff must apply
  and the engine's validator must accept the result. A refused Log fix shows the reason on the card
  (and the buddy hears it).
- **Fixes tab.** The agreed fix list, numbered, each with the steps that made the code it points at,
  **edit** (problem, fix, priority, file, symbol, line) and **remove**. **Pipeline fixes** follow
  in their own group, each with its diff rendered, **edit** (problem, change, priority, step, file,
  diff; checked again on save) and **remove**, and a secondary **Save to <file>**: after a confirm
  it writes the change into the project's own pipeline or context file, and refuses when the diff
  doesn't apply there. Under them **Decided, no change** lists the declined proposals.
- **Done.** While the review isn't done the Fixes tab has **Finish review**: it finishes the review on
  the server (`POST …/buddy/finish`), without the model, so it works even when the agent is failing.
  A running turn is stopped, pending cards are declined, and the chat shows a summary and the whole
  fix list. Saying you're done makes the buddy do the same with its `finish_review` tool.
  `buddy.done` (the view's `done` flag) is what **Rerun with fixes** waits for; a new message
  reopens the review. Finishing again keeps one done entry: the earlier one becomes a short note, so
  the fix list is shown once.
- **States.** Connecting (before the first snapshot), thinking (three dots), error (the reason, send
  again to retry), offline (the server can't be reached; the stream reconnects), and a failed call
  (send, decide, edit) shown as a dismissable line.
- **An unsent message** stays with its subject, with what it asks about: it is in the composer again when
  you come back to that PR or step (`BuddyStore`, in memory).
- **An edit of a fix** that isn't saved stays when the Buddy closes or another subject is shown: the fix
  opens in its editor again, until Save or Cancel (`fixDrafts` in `services.ts`).
- **Phone.** A sheet over the whole screen, started only when it is opened. See [On a phone](#on-a-phone).
- **Voice.** The header's word follows the voice phase while a voice session is on (its
  `data-voice` attribute carries the phase); see [Voice](#voice). A message that came in by voice
  carries `voice: true` and its bubble starts with 🎙.

### Voice

Talk to the Review Buddy instead of typing. `voice` in `services.ts` is the `VoiceStore`
(`state/voice-store.ts`, mechanic `voice-conversation`); its parts are in `voice/`. The server's
speech services are optional and set with `limnos ui --whisper-url` (speech to text, a whisper.cpp
`whisper-server`; or `LIMNOS_WHISPER_URL`) and `--tts-url` (reading aloud, an OpenAI-compatible
`/v1/audio/speech`; or `LIMNOS_TTS_URL`). The browser asks `GET /api/speech` what is on offer, on
load and when the window comes back.

- **Modes.** **Push to talk** (the default): hold Space (never while typing in a field) or hold the
  mic button; the mic records only while held, and letting go sends what was said. **Hands-free**:
  **Start listening** opens the mic and each pause ends an utterance. The choice is remembered in
  `localStorage`. The first hold opens the mic itself, so there is no separate "start" step.
- **What is sent.** An utterance is transcribed (`POST /api/speech/transcribe`) and sent as a
  message with the review's selection, marked `voice: true` (the 🎙 bubble). When a fix card is
  pending, "log it" / "yes, log it" logs it and "no change" / "skip" declines it instead; a logged
  card is confirmed with a short spoken "Logged."
- **Reading aloud.** With a TTS server the buddy's replies, new fix cards ("Proposed a fix: … Log it,
  or no change?") and the closing summary are said sentence by sentence, each sentence once
  (`voice/reply-narration.ts`), and the sentence being said is highlighted.
- **Spoken rundown.** When the server offers it (`SpeechStatus.rundown`), a reply that isn't short
  and plain (more than two sentences, or a list, table, heading, quote or code block, or code in a
  reply of more than one sentence) is said as its rundown: once the reply is final (closed by a tool
  call, so the status leaves `streaming`, or the end of the turn),
  `voice/rundown-feed.ts` asks `POST /api/speech/rundown` with the reply, the user's question and what
  was already said this turn, and its sentences are said as they stream. The phase stays `thinking`
  until it comes. Fix cards and the closing summary after it wait their turn and stay literal, as
  does "Logged." A rundown that fails (an error, no text within 10 s, or a 6 s silence after its first text) falls back to the reply as
  written; when some of it was said already, the reply as written goes on from about as far as the
  rundown got (one written sentence per spoken one), saying nothing twice. A rundown is only spoken: the chat, the buddy log and the recap keep the full reply, and
  text-only mode never asks for one. Without rundowns replies are read literally as they stream. **Stop**, or pressing
  to talk, silences it at once and drops the rundowns on their way; sentences that arrive while you hold are read when you let go.
  Hands-free doesn't listen while it reads (the mic would hear the reply).
- **Phases** (`voicePhase`): `unavailable` (no speech to text), `off`, `starting`, `blocked` (the mic
  was refused), `ready` (push to talk) or `listening` (hands-free), `hearing`, `transcribing`,
  `thinking`, `speaking`. `voiceHint` says why the mic can't be used, or that replies are text only.
- **Session.** Switching PR, or leaving the review, ends the voice session.

### Rerun with fixes

The review's way back into the pipeline: a rerun of the whole run with every PR's fix list as extra
context. The buddy never offers or starts one; it is offered only after the whole fix list has been
shown. `state/fix-rerun.ts` holds the rules; the panel is `ui/fix-rerun-panel.tsx`, a phone's sheet
`ui/phone/fix-rerun-sheet.tsx`.

- **The button** (review head, **Rerun with N fixes**), by `rerunGate`: disabled while the run is
  still running (or its status isn't known yet); before the review is done it opens the buddy's
  **Fixes** tab with **Finish review** instead of the rerun; done with no fixes it is disabled; done
  with at least one fix (counted over every PR of the run) it opens the panel.
- **From.** The default point is the earliest node, in run order, that made code a fix of any PR
  points at (`fix.steps`), as the point it reruns from (`build/02-api/implement` → `build:02`); when the run
  failed its failed node counts too. A picker offers every step and slice; a changed point says
  which point was suggested.
- **Mode.** Reforge and Patch side by side, each with one line, and **neither preselected**: nothing
  previews and Launch stays off until one is picked.
- **Pipeline fixes: Reforge only.** When any PR's list has a pipeline fix, `GET /runs/:id/fixes`
  carries `suggestedPipeline` (the run's snapshot with every pipeline fix applied, in PR order, in
  `.limnos/reviews/<run>/suggested-pipeline/`). Then Reforge is chosen and Patch is off ("A pipeline
  change needs a fresh run from the point"), the form's pipeline source is `folder` with that
  `pipelineDir` (the preview and the launch use it; the command line says `--pipeline-dir`), the
  panel shows the suggested pipeline's diff, and the steps the fixes concern count for the default
  point. A suggested pipeline that couldn't be built shows its `error` and blocks Launch. Without a
  pipeline fix nothing changes.
- **Extra context.** Every PR's fix list in one markdown, a section per repo (`GET /runs/:id/fixes`,
  the file `run-fixes.md`), editable. With more than one repo the panel says how many fixes each PR
  brings, and it warns about the PRs whose review isn't finished (their fixes so far are in).
- **Preview and command line.** Once a mode is picked the panel is a front for the Reforge / Patch
  form's `RerunForm`: the same `planRerun` preview (r17), validation and launch, and the same
  preview component. The command line uses `--context-file <path of run-fixes.md>` while the note is
  unedited, the text once edited.
- **The full form.** **Open the full Reforge / Patch form** goes to
  `#/run/<id>/rerun?from=&mode=&fixes=<repo>`, which starts its note as the run's fix list (the edited one,
  handed over in memory by `fixNotes`, else `run-fixes.md`).
- **Launch** starts the rerun and opens the new run.

### Cancel

The run header's **Cancel run** is enabled only for runs this server started. The popover has a
**Force** box. Without it the current step is asked to stop. With it the step is killed at once,
like a second Ctrl-C in the CLI.

### Step warnings

A step can warn without failing (the agent's `warn` tool, a command's `$LIMNOS_WARNINGS` file).
The UI shows what the engine stored, never wording of its own:

- **The mark.** `⚠ n` sits after the status glyph (and at the end of a status pill) wherever
  `node-presentation` gives a `warned` count above 0: a node's timeline row, a slice heading and the
  slices table (its sub-nodes summed), a stack's row (every node under it), the strata ingots, the
  run header, the runs table (the summary's `stepWarnings` count) and the live cards.
- **Step warnings.** The node detail lists the node's own warnings under its facts, in the order
  the step gave them.
- **Live.** A `Warning` event with `source: 'step'` is added to its node and to `run.stepWarnings`
  by the run-view store, once per sequence number. Engine warnings (no `source`) stay in the run's
  warnings strip; the two are told apart by `source` and their fields, never by text (r21 of the
  step warnings design).

## Code layout (`packages/ui/src/browser/`)

| Folder | What lives there |
|---|---|
| `api/` | `ui-api-client`: one method per route, SSE with reconnect, the `online` signal, `ApiFailure` (`byField`, `onFields`) |
| `router/` | `ui-router`: hash codec and the `route` signal |
| `state/` | `run-view-store` / `RunViewReducer` (snapshot + events → run view state), `review-store` / `ReviewReducer` / `ReviewMarks` (PR reviews, selection, viewed marks), `buddy-store` / `BuddyReducer` (the Review Buddy), `rerun-form`, `fix-rerun` (Rerun with fixes), `voice-store` / `VoiceReducer` (the buddy's voice conversation), `new-run-form` |
| `presentation/` | `node-presentation`: display status, metal, marks and labels, preview actions included, where Review and See the crack land, and in `run-companion` what the phone's run and step screens show; `volcano-scene`: the home's ASCII volcano; `review-presentation`: change list groups, finding and checks wording, the summary strip and badge |
| `voice/` | `voice-listener` (mic → utterances, held or by voice activity, with `speech-gate` and `wav`), `speech-playback` (the TTS queue), `reply-narration` (what is still to be said, and "log it" / "no change"), `rundown-feed` (the spoken rundowns, per reply), `talk-control` (Space and the hold button as one press and release) |
| `pwa/` | `ShellWorker`: registers the offline shell's service worker (`static/sw.js`) in a secure context |
| `ui/` | the screens and their parts (Preact components) |
| `ui/phone/` | the phone's shell, its parts (`PhoneScreen`, `Sheet`, `RunCard`) and its screens, with their styles in `phone.css` |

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
