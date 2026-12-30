# AGENTS.md

Instructions for agents (and humans) working in this repo.

## What Limnos is

Limnos runs end-to-end agent pipelines defined in YAML. Each step is a separate Claude Agent SDK
session, and steps run in a fixed order. The input is a scoping doc; a run produces code (branches)
and artifacts or step outputs. How those are presented (for example as a dyffle visualization) is
up to the client.
Stack: TypeScript on Node, the Claude Agent SDK for TS, and zod for the YAML schema.

## Architecture: engine first, clients on top

- `packages/engine` is a standalone library and the only place with pipeline logic.
- It is **client-agnostic**: no CLI, terminal, UI or dyffle concerns in it. It exposes a typed
  public API (load/validate pipelines, start and rerun runs, query runs) and an event stream for
  progress. Anyone can build their own client on it.
- `packages/cli` and `packages/ui` are clients. They depend on the engine's public API only, never
  on its internals, and never on each other. The engine never depends on a client.
- One exception: `limnos ui` in the CLI starts the UI server. The CLI loads `@limnos/ui` lazily
  (a dynamic `import()` in `packages/cli/src/commands/ui-command.ts`, only when that command runs)
  and declares it as an optional peer dependency. It uses only the UI's start function, through an
  interface declared in the CLI; it never imports the UI's types or code at build time, and the UI
  never depends on the CLI.
- The same holds for `@limnos/notch`, the CLI's second optional peer: `limnos notch` and
  `limnos ui --notch` load it lazily (`packages/cli/src/commands/notch-module.ts`) through the
  `NotchModule` interface the CLI declares (`staticDir`, `shellProblem`, `launchShell`). The notch
  depends on `@limnos/ui` only through its browser entry `@limnos/ui/browser-kit`; ui never depends
  on the notch. The Swift shell in `packages/notch/macos` builds only with `npm run build:notch`
  (darwin; a no-op elsewhere), never as part of `npm run build`.
- Run storage formats are part of the engine's contract, so clients can read them.

## Docs

- [`docs/pipeline-yaml.md`](docs/pipeline-yaml.md): the pipeline YAML spec v1. Keep it in step
  with the schema and validator rules when you change them.
- [`docs/runs-layout.md`](docs/runs-layout.md): the `runs/<id>/` layout. This is a **client
  contract**: changing the layout (files, folders, field names or meanings) means bumping
  `formatVersion` (`RUN_FORMAT_VERSION` in `packages/engine/src/run/run.ts`) and updating the doc
  in the same commit.

## Folder structure

```
limnos/
  packages/
    engine/      # client-agnostic library: YAML schema, loader, runner, context resolver,
                 # Agent SDK wrapper, public API + event stream
    cli/         # a thin client over the engine API: `limnos run <pipeline> --scope doc.md`
    ui/          # a local web client: a server over the engine API + the browser app
    notch/       # the MacBook notch client: a page served by the ui server (src/), its Node
                 # launcher (src/node/) and the Swift shell that shows it (macos/)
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
- Framework: **vitest**. `npm test` runs every package's `*.test.ts` from the root
  (`vitest.config.js`); tests import the engine's source, not its build.
- Root scripts: `npm run build`, `npm test`, `npm run lint`, `npm run typecheck`.
