# Pipelines

The pipeline library. Each file is a pipeline in the [YAML spec v1](../docs/pipeline-yaml.md); the
instruction and context files it references live in [`context/`](../context). Paths in a pipeline
resolve against the repo root, so run `limnos` from there.

## feature-from-scope

Scoping doc → technical scope → stackable slices → one stacked branch per slice in each repo it
touches → report.

| Step | Kind | Does | Output |
|---|---|---|---|
| `scope` | agent | Reads the scoping doc and both repos, writes a technical scope ([`context/scope.md`](../context/scope.md)) | `scope.md` |
| `slice` | agent | Cuts the scope into ordered, stackable slices ([`context/slice.md`](../context/slice.md)) | `slices.json` |
| `build` | stack | Per slice, on branch `limnos/<run-id>/<nn>-<slice-id>`: `implement` ([`context/implement.md`](../context/implement.md)), then `verify-backend` and `verify-frontend` | each slice's `summary` |
| `report` | agent | Reads the scope, the slices and every summary on top of the stack ([`context/report.md`](../context/report.md)) | `report.md` |

### Run it

It takes a scoping doc and two git repos named `frontend` and `backend`, each with a `main`
branch. Your checkouts are never touched: the run works in its own worktrees under
`runs/<run-id>/workspace/`.

```sh
npm install && npm run build            # once
npx limnos validate pipelines/feature-from-scope.yaml
npx limnos run pipelines/feature-from-scope.yaml \
  --input scope=path/to/scoping-doc.md \
  --repo frontend=../web --repo backend=../api
```

A real run starts many Agent SDK sessions (one for `scope`, `slice` and `report`, one per slice)
and costs real money; `limnos show <run-id>` shows the cost so far. To try the slicer without
building anything, stop after it with `--to slice`, then continue with
`limnos rerun <run-id> --from build`. After editing an instruction file, rerun from the step that
uses it, e.g. `limnos rerun <run-id> --from build:03`. Ctrl-C stops the current step and saves
the run as failed.

Results: `limnos show <run-id>` lists the steps, outputs and branches per repo. The branches stay
in your repos (`git log limnos/<run-id>/02-<slice-id>`), and the report is at
`runs/<run-id>/steps/report/out/report.md`.

### The verify steps

`verify-backend` and `verify-frontend` must make sense for any repo, so each one:

1. skips the repo when the current slice doesn't list it in `repos`;
2. skips the repo when it has no `package.json` with a `test` script (npm's
   `no test specified` placeholder counts as none);
3. installs dependencies when `node_modules` is missing (`npm ci` with a lockfile, else
   `npm install`), since a fresh worktree has none;
4. runs `npm test`; a non-zero exit fails the slice and stops the run.

They have `git.commit: none`, so a test run that leaves files git doesn't ignore fails the step.
For another stack (pnpm, make, pytest, cargo…), change the `run:` of these steps.

### Adapting it

- **One repo, or other names**: change the `git` inputs and the `repo:` context sources, `cwd`s
  and repo names in the verify steps to match. Repo names are the input names.
- **Another base branch**: set `base:` on the repo input.
- **Model and tools**: `defaults` sets them for every agent step; a step can override them.
