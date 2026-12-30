# Pipeline YAML spec v1

A pipeline is one YAML file: declared inputs, defaults, and an ordered list of steps. Steps run one
after another, each agent step in its own fresh Agent SDK session. This document describes v1 as
implemented (`packages/engine/src/schema/pipeline-schema.ts` and `validator/rules/`). Check a file
with `limnos validate <pipeline>`.

All objects are strict: an unknown key is an error. Ids and names (pipeline, inputs, steps,
outputs, repos, slices) are kebab-case (`build-api`). Paths in a pipeline (instructions, `file:`
context) resolve against the project root, the folder you run `limnos` from. They must stay inside
it: an absolute path or one with a `..` segment fails validation (`file-outside-project`).

## Top level

| Key | Required | Meaning |
|---|---|---|
| `name` | yes | Kebab-case pipeline name |
| `description` | no | Free text |
| `inputs` | no | Declared inputs by name (below); at least one must be a repo (`type: git`) |
| `defaults` | no | Settings every agent step inherits: `model`, `tools` (list), `permissionMode` (`default`, `acceptEdits`, `bypassPermissions`, `plan`; default `acceptEdits`), `maxTurns` (positive integer) |
| `env` | no | Environment variables for every step; values may be strings, numbers or booleans (turned into strings) |
| `steps` | yes | At least one step |

## Inputs

| `type` | Keys | Value |
|---|---|---|
| `file` | `description`, `required` (default false), `default` | A path relative to the project root; the file must exist and is copied into the run |
| `text` | `description`, `required`, `default` | A string |
| `git` | `description`, `base` (required), `default`, `context` | A repo. The input's name is the repo name everywhere (context, templates, `cwd`, refs, events, CLI); `base` is the branch the run starts from by default: a new run can override it per repo (`limnos run --base <repo>=<ref>`, or the base field of the UI's New run form) with any ref git resolves, and a rerun keeps its parent's base; `default` is the repo path when the run gives none; `context` is the repo's context: an ordered list of files in the project (not the repo) with its conventions for agents (below). Each is a literal path relative to the project root: no globs, no `..`, no file twice. Only a git input takes `context` |

Values come from `--input name=value` and `--repo name=path`.

## Steps

Step ids are unique across the whole pipeline, sub-steps included.

### Common keys (agent and command)

| Key | Default | Meaning |
|---|---|---|
| `id` | | Kebab-case, unique |
| `kind` | | `agent` or `command` (a stack has no `kind`) |
| `outputs` | `[]` | Declared outputs (below) |
| `git.commit` | `auto` | `auto` commits changes after the step; `none` fails the step if it changed any file |
| `onFailure` | `stop` | The only value in v1: a failed step stops the run |

### `kind: agent`

| Key | Required | Meaning |
|---|---|---|
| `prompt` | yes | The task, templated |
| `instructions` | no | An md file appended to the system prompt |
| `context` | no | Context sources (below) |
| `model`, `tools`, `permissionMode`, `maxTurns` | no | Override `defaults` |
| `env` | no | Merged over the pipeline's `env` |

The agent works in the run workspace (`runs/<id>/workspace/`, one folder per repo). Its message
lists the prompt, the context as labelled paths, its output dir and the repo folders.

### `kind: command`

| Key | Required | Meaning |
|---|---|---|
| `run` | yes | A shell command, templated; inserted values are shell-quoted |
| `cwd` | no | `workspace` (default), `output` (the step's output dir) or a repo name |
| `env` | no | Merged over the process env and the pipeline's `env` |

A command step takes **no `context[]`**: reach earlier outputs through templates, e.g.
`{{steps.<id>.outputs.<name>}}`, which renders a path. A non-zero exit fails the step.

### Stack (`foreach`)

A step with `foreach` is a stack. It runs its sub-steps once per slice of a slice list, each slice
on its own branch.

| Key | Required | Meaning |
|---|---|---|
| `id` | yes | |
| `foreach.slices` | yes | `{ step, output }`: an earlier output with `type: slices` |
| `steps` | yes | At least one sub-step: agent or command steps (stacks don't nest) |
| `onFailure` | no | `stop` |

A stack has no `kind`, `outputs`, `context` or `git`. Inside a slice a sub-step sees the steps
before the stack and the earlier sub-steps of the same slice. After the stack, later steps refer to
the stack's id (not its sub-steps): its outputs are every sub-step output name, each as the list of
paths across slices, in slice order. The first failed sub-step fails the slice and the stack.

## Context sources (agent steps)

Each entry of `context:` has exactly one of these keys. Context is always delivered as **paths**,
never inlined; within a source, paths are sorted.

| Source | Gives |
|---|---|
| `{ input: <name> }` | A file input's copy; a text input written to `context/input-<name>.txt` |
| `{ step: <id>, output: <name> }` | That output of an earlier step; without `output`, all its outputs. A stack's output gives one path per slice |
| `{ file: <path> }` | A file from the pipeline (read from the run's snapshot) |
| `{ repo: <name>, paths: <glob or list> }` | Matching files in the repo's worktree (`.git` excluded); globs are relative, no `..` |
| `slice: current` | Stack only: `context/slice.json`, the slice plus `index`, `total`, `key`, `branch` |
| `{ slice: previous, output: <name> }` | Stack only: this sub-step's output in every earlier slice |
| `slices: all` | Stack only: the slice list file |

Validation checks that inputs and repos are declared (an input that is a repo must use `repo:`),
steps are earlier, outputs exist, `file:` exists, and slice sources sit inside a stack.

**Repo context.** Besides its declared context, an agent node gets the `context` files of its
repos' git inputs; command steps never do. A top-level node gets every repo's; a node in a stack
gets the repos its slice lists, or every repo when the slice lists none. They come per git input
in declared order, files in the order written, read from the run's pipeline snapshot, each
labelled `Context for repo <name>: <basename>`. A file the step also declares appears once, at
its declared place. The bundle order is repo context, declared context, extra context
([reruns](#reruns)), previous outputs. A repo's own `AGENTS.md` or `CLAUDE.md` is never read
automatically: put its conventions in the repo context, or declare them with `repo:` and `paths:`.

## Outputs

```yaml
outputs:
  - { name: scope, file: scope.md, type: md }
```

| Key | Meaning |
|---|---|
| `name` | Unique per step |
| `file` | Relative to the step's output dir (`out/`), no `..` |
| `type` | `md`, `json` (must parse), `slices` (below), or omitted (untyped: must exist) |

After the step, every declared file must exist and pass its type; otherwise the step fails.

- **`summary`** is reserved on agent steps: every agent step has it implicitly, its final message
  written to `out/summary.md`. So on an agent step a declared output may not use the file
  `summary.md` either: the summary would overwrite it.
- **`type: slices`** is allowed on agent steps only. The file is JSON:

  ```json
  { "slices": [ { "id": "auth-api", "title": "Auth API", "description": "…md…",
                  "repos": ["backend"], "acceptance": ["…"], "dependsOn": [] } ] }
  ```

  At least one slice; `id` (kebab-case, unique), `title` and `description` are required; `repos`
  may only name the run's repos (omitted = all repos); `dependsOn` may only name earlier slices; no
  other keys. Order is list order.

## Step warnings

A step can warn about its own work. A warning never blocks or fails anything: it signals that
something isn't going optimally, and the CLI and the UI show it on the node. Nothing is declared
in the YAML.

- **Agent steps** have the `warn` tool (`mcp__limnos__warn`, input `{ message }`) in every session.
  It is always allowed, whatever `tools` and `permissionMode` say, so don't list it. The tool
  explains itself to the agent; say in the step's instructions *when* to warn. It answers
  `recorded`, or why the warning wasn't kept.
- **Command steps** get the env var `LIMNOS_WARNINGS`: the path of a fresh file. Each non-empty line
  the command writes to it is one warning, read when the command exits (also when it fails or is
  cancelled), and the file is then removed. Folders a killed process left behind (`limnos-warnings-*`
  in the OS temp folder, older than a day) are removed when a later command step starts. Example:
  `echo "3 tests skipped" >> "$LIMNOS_WARNINGS"`.

Each warning is trimmed and put on one line, cut at 300 characters. Empty warnings and duplicates
are dropped, and a node keeps at most 10. A failed node keeps its warnings, and a reused node keeps
its parent's. A patched or fresh node starts without any. Warnings don't count in the fingerprint.

An instructions snippet for an architect step:

```md
When you finish, count the open questions in your design. If there are more than five, call the
`warn` tool with "too many open questions (<n>)" before your final message, so the user knows the
design needs another round. Carry on with the step either way.
```

## Templates

`{{…}}` in `prompt` and `run`. Every variable is checked at validation for the step's position.

| Variable | Value |
|---|---|
| `inputs.<name>` | A file input's copy path or a text input's value; empty if optional and not given |
| `steps.<id>.outputs.<name>` | An earlier step's output path; a stack's output is its paths joined by spaces |
| `slice.id`, `slice.title`, `slice.index`, `slice.branch` | Stack only: the current slice; `index` is 1-based |
| `slice.repos` | Stack only: the slice's repos, comma-separated (all repos if it lists none) |
| `repos.<name>.path` | The repo's worktree |
| `repos.<name>.baseRef` | The base **commit SHA** the run started from (not the branch name) |
| `run.id` | The run id |
| `workspace` | The run workspace folder |
| `outputDir` | This step's output dir |

In a command's `run:`, every inserted value is shell-quoted (one word; a list becomes one word per
path), so a path or title with spaces stays intact. Don't add your own quotes around a variable.

## Git: branches and commits

Every repo gets a worktree at `runs/<id>/workspace/<repo>/` on the **run branch**
`limnos/<run-id>/run`, made from the base commit. Source checkouts are never touched.

**Slice branches** are `limnos/<run-id>/<nn>-<slice-id>` (the slice key: 1-based index padded to at
least 2 digits). For each slice:

- The branch is created in every repo the slice lists (all repos if it lists none), with the same
  name in each.
- In each repo it starts from that repo's head: its previous slice branch, or its run branch before
  its first slice. So each repo gets its own stack of only the slices that touch it.
- Repos the slice doesn't list stay where they are; changes in such a repo fail the sub-step.
- After the stack every repo is on the top of its stack, so later steps see all changes.

**Commits** (`git.commit: auto`): after a step succeeds, each repo with changes gets one commit on
the branch it is on:

```
limnos(<step>[/<slice-key>]): changes from step <step>     # top-level step
limnos(build/02-auth-api): changes from implement          # sub-step

Limnos run <run-id>
```

With `git.commit: none`, any changed file fails the step. Commits are recorded in `refs.json` and the
node's `status.json`.

**Commits a step makes itself** (an agent's Bash or a `run:` that calls `git commit`) are adopted
when the step stays on its branch and only adds commits: they are recorded and published like the
engine's own, and they count as changes for the rules above (so they fail a `git.commit: none` step,
or a sub-step that commits in a repo its slice doesn't list). A step that switches branch, detaches
HEAD or rewrites the branch so it no longer descends from the recorded commit fails.

## Stopping early: `--to`

`limnos run … --to <step>` stops after that top-level step; the rest are `skipped`, and the run
succeeds if everything up to it did.

## Reruns

`limnos rerun <run-id> --from <point>` makes a **new** run (the parent is never changed) that reuses
the parent's nodes before the point and runs again from there.

- **Point**: a top-level step (`build`) or a slice of a stack (`build:03` by index, `build:auth-api`
  by id), not a sub-step. With a slice, the earlier slices are reused against the parent's slice
  list.
- **Reuse**: reused nodes are copied byte for byte (outputs, transcript) and marked `reused`; their
  branches are recreated under the new run id at the recorded SHAs. They cost nothing.
- **Pipeline**: by default the current files on disk (or `--pipeline <path>`); `--snapshot` uses
  the parent's snapshot instead; `--pipeline-dir <dir>` loads it from a folder laid out like a
  snapshot (`pipeline.yaml` plus every referenced file at its project-relative path, e.g.
  `<dir>/context/scope.md`), relative to the project root and inside it, and resolves its
  instructions and `file:` context inside that folder rather than the project root. A client uses
  it to rerun with a changed copy of a run's pipeline. They exclude each other.
- **Checks**: same repos as the parent (it uses the parent's repo paths); the steps before the
  point keep their ids, kinds and order; reused slices have the same sub-steps; the parent reached
  the point (every reused node succeeded or was reused).
- **Inputs**: the parent's values, with `--input` overrides; they only affect steps that run again.
- **Mode**: by default a rerun is a `reforge`: the nodes from the point run again from scratch.
  With `--patch` it is a `patch`: each node from the point starts from its result in the parent
  and changes it, instead of starting over.
  - A patch **needs new extra context** (`--context-text` or `--context-file`): it says what to
    change. Without it the rerun is refused (`invalid-value` on `extraContext`).
  - A node with a succeeded result in the parent is **patched**: its own commits from the parent
    are replayed onto the branch first (a fast-forward when nothing before it changed, else
    cherry-picks that keep the original messages), its output folder starts with copies of its
    previous outputs, and it runs with them as context (`Your previous output <name>`, after the
    extra context). An agent's task message opens with a patch preamble naming the parent run and
    its previous outputs (and a conflict section first, when its replay conflicted). Its node is marked `patchedFrom` and records
    the commits it `replayed` ([runs layout](runs-layout.md)). A node the parent has no result for
    runs **fresh**, as in a reforge.
  - **Slices** are matched by id: when a patched slicer changes the list, a kept slice is
    patched, a new one runs fresh and a dropped one is left out with a warning. Every later slice
    is restacked on the patched slice before it, by replaying its own commits. A patched slice
    replays only in the repos it lists now: its commits in a repo it dropped are left out with a
    warning.
  - **Conflicts**: when a replay conflicts in a repo, that repo's commits are applied as one
    squashed, uncommitted three-way change instead, so there is one conflict and no commit is
    lost. An agent step gets the conflict: its task message lists the repo, the conflicted files and the
    replayed commits, and it must resolve the markers. Its commit concludes the replay (one commit
    with the replayed range and its own work, the message naming the replayed commits) and is
    refused, failing the node, while a file holds conflict markers or is still unmerged and
    untouched since the conflict (a binary or modify/delete conflict has no markers: the agent
    changes the file, or runs `git add`/`git rm` on it to keep it as it is); the node
    records the `resolvedConflicts`. A command step can't resolve a conflict: it fails, with the
    repo's head restored. A pending replay is committed even under `git: { commit: none }`.
- **Extra context**: `--context-text "<text>"` and `--context-file <path>` (both repeatable; a file
  is a relative path inside the project root that exists, else `file-outside-project` or
  `file-not-found`) add context no YAML declares. Every agent step that runs again gets each entry
  as a path after its declared context, labelled `Additional context from the user for rerun
  <id>`; reused nodes and command steps never get it. A rerun inherits its parent's extra context:
  the entries add up over reruns, each labelled with the run that added it. They are copied into
  the run's `extra-context/` folder ([runs layout](runs-layout.md)) and `limnos show` lists them.
- **Fingerprint warnings**: each node records a fingerprint of its definition, settings,
  instructions, context files, repo context, inputs and extra context, and for a patched node the result it
  patched (`basis`). When a reused node would fingerprint differently now, the
  rerun warns (`reused step \`<step>\` changed since run <id>: context, …`) and records it in
  `run.json` `warnings`. It still reuses the node; rerun from earlier to pick the change up. Extra
  context never makes a reused node warn: reused nodes don't get it.
- **Dry run**: `--dry-run` (with the same flags as the rerun) shows what the rerun would do and
  starts nothing: no run in `runs/`, no branch and no worktree in your repos (`engine.planRerun`).
  It lists every node in run order with its action (`reuse`, `run`, `patch` or `fresh` in a patch,
  or `skip` after `--to`), in a patch the parent commits each repo will replay, node by node, the
  fingerprint warning and changed components of each reused node (the same warnings the rerun
  would give), the branch tips restored per repo, the extra context the rerun would carry
  (inherited, then new), and marks a stack whose slice list is made again by a step that runs
  again: its slices are unknown until then. `--json` prints the preview as JSON. Validation errors
  are the same as the rerun's.

## Rejected keys

| Keys | Error |
|---|---|
| `retries`, `when`, `loop`, `checks`, `budget`, `mcpServers`, `extends`, `include`, `parallel`, `schema` | "not supported in v1 (planned for a later version)" |
| `timeout` | "not part of the v1 spec" |

Any other unknown key is "unknown key".

## Example

```yaml
name: tiny
inputs:
  scope: { type: file, required: true }
  app:   { type: git, base: main }
defaults:
  model: claude-opus-5-5
  tools: [Read, Grep, Glob, Edit, Write, Bash]
steps:
  - id: slice
    kind: agent
    prompt: Slice the scoping doc into small, stackable parts.
    git: { commit: none }
    context:
      - input: scope
    outputs:
      - { name: slices, file: slices.json, type: slices }
  - id: build
    foreach:
      slices: { step: slice, output: slices }
    steps:
      - id: implement
        kind: agent
        prompt: "Implement slice {{slice.index}}: {{slice.title}}"
        context:
          - slice: current
          - { slice: previous, output: summary }
      - id: test
        kind: command
        cwd: app
        git: { commit: none }
        run: npm test
```

A complete, commented pipeline: [`pipelines/feature-from-scope.yaml`](../pipelines/feature-from-scope.yaml).
