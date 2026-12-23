# AGENTS.md

Instructions for agents (and humans) working in this repo.

## What Limnos is

Limnos runs end-to-end agent pipelines defined in YAML. Each step is a separate Claude Agent SDK
session, and steps run in a fixed order. The input is a scoping doc; the output is code, artifacts
and a dyffle visualization. A read-only UI sits on top of the run storage.
Stack: TypeScript on Node, the Claude Agent SDK for TS, and zod for the YAML schema.

## Folder structure

```
limnos/
  packages/
    engine/      # YAML schema, loader, runner, context resolver, Agent SDK wrapper
    cli/         # `limnos run <pipeline> --scope doc.md`
    ui/          # read-only web app over run storage
  pipelines/     # pipeline YAML files (the library)
  context/       # md instruction / context files referenced by pipelines
  runs/          # run outputs, one folder per run (gitignored)
```

New code goes in these places. Packages are npm workspaces (`packages/*`) and extend
`tsconfig.base.json`. Don't add new top-level folders without a reason.

## Programming style

We write object-oriented code.

- Model the domain as classes with clear, single responsibilities.
- Depend on interfaces or abstractions, not on concrete classes; inject dependencies.
- Favour composition over inheritance.
- Aim for the best-fitting design pattern (Strategy, Factory, Builder, Command, Observer, Adapter, …)
  and name it in the class name or a short comment when it isn't obvious.
- Don't force a pattern where a plain class is simpler.

## Code style & linting

- `npm run lint` must pass before every commit (`npm run lint:fix` fixes most formatting).
- `if`, `else`, loops and functions always use curly braces, and the body always goes on its own
  line, never on the same line as the braces:

  ```ts
  if (done) {
    return;
  }
  ```

- Expression-bodied arrows are fine: `items.map(x => x * 2)`.
- The ESLint config (`eslint.config.js`) is the source of truth for style; don't argue with it in
  code, change it in a dedicated commit if a rule is wrong.

## Commits

- Small and logical: one coherent step per commit.
- A clear message: first line says what changed in a few words, the body says why.

## Tests

- Write tests next to the code they cover (`foo.ts` → `foo.test.ts`).
- Framework: _to be decided._
