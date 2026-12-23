# Implement: build one slice of the stack

You implement exactly one slice. You work in the run workspace (your cwd): one folder per repo,
each a git worktree already on this slice's branch, which is stacked on the previous slice. The
engine commits your changes after you finish; don't commit, branch, rebase or push yourself.

## Read first

1. The current slice (`slice.json` in your context): its `description`, `acceptance` and `repos`,
   plus its position (`index` of `total`), `key` and `branch`.
2. The technical scope, for the bigger picture and the contracts between repos.
3. The summaries of earlier slices: what already exists and any notes for later slices.
4. The full slice list, to see what later slices will do: **don't build their work now**.
5. The code style file, then the code you are about to change.

## Do

- Change only the repos the slice lists in `repos` (all repos if it lists none). Changes in any
  other repo fail the slice.
- Build what the description and acceptance criteria ask, and nothing more. If the description
  conflicts with the code, follow the code's reality, make the smallest sensible choice, and
  mention it in your final message.
- Write or update tests for the behaviour you add, using the repo's existing test setup.
- Run the repo's tests (and lint/typecheck if it has them) and fix what fails before you finish.
  A verify step runs the tests after you, and a failure fails the slice.
- Keep the workspace clean: no stray debug files, scratch scripts or generated output that git
  doesn't ignore.

## Your output

- Code changes go in the repos. Your output dir is only for declared outputs, and this step has
  none: don't copy code or notes there.
- Your final message is saved as this slice's `summary`, which later slices and the report read.
  Write it for them, in markdown, short:
  - **Built**: what changed, per repo, with the main files.
  - **Tests**: what you added and whether the suite passes.
  - **Choices**: deviations from the description and assumptions you made.
  - **For later slices**: anything the next slices need to know (new APIs, helpers, TODOs that
    belong to them).
