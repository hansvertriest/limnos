# Code style

The repo's own conventions win. Read its "Context for repo …" entries, its README, lint config
and neighbouring code first, and match them. Where a repo says nothing, use these defaults:

- **Small, focused changes.** Touch only what the slice needs. Don't reformat, rename or refactor
  unrelated code.
- **Follow the existing structure.** Put new code where similar code lives; reuse existing
  helpers, types and patterns instead of adding parallel ones.
- **Names say what things are.** Full words, no abbreviations; functions are verbs, values nouns.
- **Clear over clever.** Early returns over deep nesting; small functions with one job; no dead
  code, commented-out code or leftover debug output.
- **Types at the edges.** Type public functions and data crossing module or repo boundaries; keep
  API contracts exactly as the scope defines them.
- **Errors are handled, not hidden.** Validate input at the boundary, fail with a useful message,
  never swallow exceptions silently.
- **Tests come with the code.** Test behaviour, not implementation; one clear case per test, named
  after what it checks; cover the edge cases the scope names.
- **Comments explain why**, not what. Update docs and comments that your change makes wrong.
- **No new dependencies** unless the slice needs one and the repo has nothing that does the job.
- **Lint and tests pass** before you finish.
