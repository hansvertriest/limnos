// Serves the notch page for development: starts the built @limnos/ui server with the notch's
// static folder (`extraStaticDirs`), so http://127.0.0.1:<port>/notch.html shows the notch on the
// API's origin. Run `npm run build` once first (the ui server comes from its build), then
// `npm run dev -w @limnos/notch [-- --port 4318]`. In the page's console,
// `window.limnosNotch.setExpanded(true)` opens the panel the way the shell does on hover.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startUiServer } from '@limnos/ui';

const staticDir = fileURLToPath(new URL('../static', import.meta.url));
const root = process.env.INIT_CWD ?? process.cwd();
const portArg = process.argv.indexOf('--port');
const port = portArg >= 0 ? Number(process.argv[portArg + 1]) : 4318;

const server = await startUiServer({
  config: { projectRoot: root, runsDir: resolve(root, 'runs') },
  port,
  open: false,
  extraStaticDirs: [staticDir],
});
console.log(`notch: ${server.url}notch.html  (fake notch; add ?w=200&h=32&real=1 for a real one)`);
console.log('       window.limnosNotch.setExpanded(true) opens the panel. Ctrl-C stops.');

let closing = false;
process.on('SIGINT', () => {
  if (closing) {
    return;
  }
  closing = true;
  void server.close().then(() => process.exit(0));
});
