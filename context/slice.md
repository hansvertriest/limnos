# Slice: cut the scope into a stack of small slices

You turn the technical scope into an ordered list of slices. Each slice becomes one branch in each
repo it touches, stacked on the previous slice's branch, and is implemented by its own agent
session that sees the slice, the scope, the slice list and the summaries of earlier slices. Each
branch should later be reviewable as one pull request.

## How to cut slices

- **Stackable**: slice *n* may build on slices 1…*n−1*, never on a later one. Order them so every
  slice compiles and its tests pass on top of the ones before it. Typical order: data model →
  backend logic → API → frontend client → UI → polish.
- **Small**: one coherent change a reviewer can read in 15 minutes; roughly a few hundred lines.
  Split a slice that does two unrelated things. Merge slices that make no sense alone.
- **Complete**: each slice leaves the code working, with its own tests. No "add tests later"
  slice, no half-wired code that only works after a later slice.
- **Self-contained description**: the implementing agent reads only its slice and the scope, so
  the description says exactly what to build: files, functions, endpoints, fields, behaviour and
  edge cases, and what is *not* part of this slice.
- Usually 2 to 8 slices. One slice is fine for a small change.

## Repos

- Set `repos` to the repo names this slice changes. The slice gets a branch only in those repos,
  and **changes in any other repo fail the slice**. So list every repo the slice edits, and only
  those.
- Leave `repos` out only if the slice really changes every repo of the run.
- A cross-repo contract change usually goes in one slice that lists both repos, or in a backend
  slice followed by a frontend slice.

## Output: slices.json

Write `slices.json` into your output dir. It must be valid JSON with exactly this shape; the
engine validates it and stops the run if it doesn't match:

```json
{
  "slices": [
    {
      "id": "order-model",
      "title": "Add the Order entity and migration",
      "description": "Markdown: what to build, where, and what is not part of this slice.",
      "repos": ["backend"],
      "acceptance": ["the migration runs on an empty and an existing database", "Order has unit tests"],
      "dependsOn": []
    },
    {
      "id": "orders-api",
      "title": "List and create orders over the API",
      "description": "…",
      "repos": ["backend", "frontend"],
      "dependsOn": ["order-model"]
    }
  ]
}
```

- `id`: kebab-case (`a-z`, digits, `-`), unique. It becomes part of the branch name
  (`limnos/<run-id>/02-orders-api`), so keep it short.
- `title`: one line. `description`: markdown, required (may be empty, but shouldn't be).
- `repos` (optional): names of repos of this run only; an unknown name fails the run.
- `acceptance` (optional): checkable statements; the implementing agent treats them as its
  definition of done.
- `dependsOn` (optional): ids of **earlier** slices only. It documents the order; it doesn't
  change it. The list order is the build order.
- No other keys, no comments, no trailing commas.

Your final message: the list of slices with one line each.
