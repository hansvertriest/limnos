# @limnos/notch

A show-only pixel-art volcano over the MacBook notch. Collapsed, a lava lip and two ears sit around
the notch: the strata of each run's steps, `+n` for more runs, and the FORGED / CRACKED word when a
run ends. On hover the shell expands it into a 440 × 176 panel that shows a magma cone per run, the
vents and lava tubes of its steps and slices, cost and commits, and a ticker of the newest agent
message. Design: a4 "Design: Notch model" (v2) and a3 "Design: Forge notch" (v5, section 2).

## How it fits

- **The page** (`static/notch.html` + the bundle `static/notch/notch.js`) is browser code. It reaches
  `@limnos/ui` only through `@limnos/ui/browser-kit` (rule r8; lint enforces it). The kit is
  compiled into the bundle from ui's source.
- **Serving**: `startUiServer({ extraStaticDirs: [<this package>/static] })` serves the page on the
  API's origin, behind the same localhost guard, so it reads the `runs` and `run` topics with no
  CORS and no new route.
- **The shell** (a later task) loads `notch.html?w=<pt>&h=<pt>&real=0|1` in a transparent,
  click-through web view. It sizes the window once (`notchWindowSize`) and calls
  `window.limnosNotch.setExpanded(bool)` on hover. See `src/notch-shell-protocol.ts`.

| file | what |
| --- | --- |
| `notch-view-state.ts` | what the notch shows at one moment |
| `notch-fold.ts` | run list + run frames → model → `NotchViewState` (pure; frames go through the kit's `RunViewReducer`) |
| `notch-view-store.ts` | follows the runs topic and up to 3 run topics, re-projects every 500 ms |
| `notch-frame.ts`, `notch-art.ts`, `notch-scene.ts` | state + geometry + tick → one frame of toned primitives (pure, seeded, stepping the shared `EruptionRhythm`) |
| `notch-renderer.ts`, `notch-palette.ts` | paints a frame on a canvas: palette, heat tint, block font, devicePixelRatio |
| `notch-page.ts` | the entry: query, store, 12 fps loop (paused while hidden, still frames under reduced motion), the hook |

## Develop

```sh
npm run build                      # once: engine, ui, notch, cli
npm run dev -w @limnos/notch       # bundles the page, serves http://127.0.0.1:4318/notch.html
npm run dev:page -w @limnos/notch  # in another terminal: rebuild the bundle on change
```

In the page's console, `window.limnosNotch.setExpanded(true)` opens the panel and `false` closes it.
`?w=200&h=32&real=1` draws for a real notch (its pixels hidden) instead of the faked one. Tests run
from the root with `npm test`.
