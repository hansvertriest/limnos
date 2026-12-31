# @limnos/notch

A show-only pixel-art volcano over the MacBook notch. Collapsed, a lava lip and two ears sit around
the notch: the strata of each run's steps, `+n` for more runs, and the FORGED / CRACKED word when a
run ends. On hover the shell expands it into a 440 × 176 panel that shows a magma cone per run, named
by its scoping doc (the pipeline smaller below it; the pipeline alone for a run without a doc), the
vents and lava tubes of its steps and slices, cost and commits, a ticker of the newest agent
message under its run's doc name, and the recently ended runs by doc name.

When a run goes into the fire after the notch connected, it **ignites** (a8 "Design: Notch run-start
animation", concept A · Flare, 2 s). Collapsed, the lip dims and the notch trembles, then the lip
goes white hot, flame wings burst up both ears over the menu bar, bombs arc out and a jet pours
under the lip. The fire then draws back into the left ear, where the new strata column flashes up
layer by layer. **IGNITED** flares in the right ear and then types the doc's name (the pipeline
without a doc). A name wider than the ear (86 pt) scrolls as a marquee. Expanded, the ground cracks,
a fire pillar shoots up, the cone rises out of it, its name types in hot and the ticker row becomes
an `IGNITED <doc> · <pipeline>` banner. The rules:

- A start while another flare plays waits until that one is 60 % along, then skips its wind-up.
  The ear shows the newest name.
- A run beyond the 3 shown still flares, with no column.
- If a run ends during its flare, FORGED / CRACKED follows once the flare is over.
- Nothing is drawn inside a real notch.
- Under reduced motion there is one flash of the lip, then the settled state, with the name held
  for as long as the ignite lasts (the flare plus a 2.5 s hold).

Design: a4 "Design: Notch model" (v2) and a3 "Design: Forge notch" (v5, section 2).

## How it fits

- **The page** (`static/notch.html` + the bundle `static/notch/notch.js`) is browser code. It reaches
  `@limnos/ui` only through `@limnos/ui/browser-kit` (rule r8; lint enforces it). The kit is
  compiled into the bundle from ui's source.
- **Serving**: `startUiServer({ extraStaticDirs: [<this package>/static] })` serves the page on the
  API's origin, behind the same localhost guard, so it reads the `runs` and `run` topics with no
  CORS and no new route.
- **The launcher** (`src/node/notch-launcher.ts`, the package's Node export, built into `dist/`)
  gives `staticDir`, `shellProblem()` and `launchShell(serverUrl)`. It spawns
  `macos/.build/release/limnos-notch --url <server>/notch.html` with a held stdin pipe and returns
  `{ exited, stop() }`. `stop()` closes stdin, then sends SIGTERM, then SIGKILL.
  `LIMNOS_NOTCH_SHELL=<path>` runs another binary. The CLI's `limnos notch` and `limnos ui --notch`
  load it lazily as an optional peer.
- **The shell** (`macos/`, SwiftPM, AppKit + WebKit, Command Line Tools only) is an accessory app
  (no Dock icon). It shows a borderless, non-activating, always click-through panel above the menu
  bar on every Space. The panel is placed over the notch found from `safeAreaInsets` and the
  auxiliary top areas, or over a faked notch at the top centre of the main screen, and is re-placed
  when the screens change. Inside it, a transparent web view loads
  `notch.html?w=<pt>&h=<pt>&real=0|1`. The window is sized once (`notchWindowSize`, mirrored in
  `NotchPlacement.swift`). On hover over the notch and its ears (the whole panel once expanded) it
  calls `window.limnosNotch.setExpanded(bool)`. It quits when stdin closes. A reload cancelled by a
  newer one (screen changes are debounced by 0.3 s) is not an error. See `src/notch-shell-protocol.ts`.
  Its exit codes:

  | code | meaning |
  | --- | --- |
  | 0 | stdin closed, or it was asked to quit |
  | 2 | bad arguments |
  | 3 | the page didn't load, answered HTTP ≥ 400, or never installed the hook (a server without this folder answers with the app's `index.html`) |
  | 4 | there is no screen to show the notch on |

| file | what |
| --- | --- |
| `notch-view-state.ts` | what the notch shows at one moment: per run its scoping doc's name (null without one) and its pipeline; the ignites |
| `notch-fold.ts` | run list + run frames → model → `NotchViewState` (pure; frames go through the kit's `RunViewReducer`); detects and queues ignites |
| `notch-view-store.ts` | follows the runs topic and up to 3 run topics, re-projects every 500 ms |
| `notch-frame.ts`, `notch-art.ts`, `notch-scene.ts` | state + geometry + tick → one frame of toned primitives (pure, seeded, stepping the shared `EruptionRhythm`) |
| `notch-ignite.ts` | the run-start flare: its tick timeline per ignite and the pieces the scene composes (part of notch-scene) |
| `notch-renderer.ts`, `notch-palette.ts` | paints a frame on a canvas: palette, heat tint, block font, devicePixelRatio |
| `notch-page.ts` | the entry: query, store, 12 fps loop (paused while hidden, still frames under reduced motion, with a flare's one lip flash shown for 400 ms), the hook |
| `node/notch-launcher.ts` | the Node entry: `staticDir`, `shellProblem`, `launchShell` (tested with a fake spawn) |
| `../macos/Sources/LimnosNotch/` | the Swift shell: `NotchPlacement`, `NotchPanel`, `NotchWebView`, `HoverMonitor`, `StdinWatcher`, `NotchShell` |

## Develop

```sh
npm run build                      # once: engine, ui, notch, cli
npm run dev -w @limnos/notch       # bundles the page, serves http://127.0.0.1:4318/notch.html
npm run dev:page -w @limnos/notch  # in another terminal: rebuild the bundle on change
```

The real thing, on a Mac:

```sh
npm run build:notch                # swift build -c release in macos/ (a no-op off macOS)
npx limnos notch [--port N]        # or: npx limnos ui --notch
```

The shell has no tests of its own: build it and look. Check the placement, the fake notch on a Mac
without one, hover, Spaces and full-screen apps, and that it quits on Ctrl-C and when its parent is
killed.

In the page's console, `window.limnosNotch.setExpanded(true)` opens the panel and `false` closes it.
`npm run check -- --notch` shoots every state, including a flare mid-blast (`ignite-blast-*`) and at
its name (`ignite-name-*`), into `check-output/notch/`. `?w=200&h=32&real=1` draws for a real notch (its pixels hidden) instead of the faked one. Tests run
from the root with `npm test`.
