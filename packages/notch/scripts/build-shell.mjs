// Builds the notch shell (macos/, SwiftPM) with `swift build -c release`. Only on macOS: elsewhere
// it says so and does nothing, so `npm run build:notch` is safe on Linux and CI.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  console.log('build:notch: the notch shell is macOS only; nothing to build here.');
  process.exit(0);
}
const packagePath = fileURLToPath(new URL('../macos', import.meta.url));
const result = spawnSync('swift', ['build', '-c', 'release', '--package-path', packagePath], { stdio: 'inherit' });
if (result.error !== undefined) {
  console.error(`build:notch: can't run swift (${result.error.message}); install the Command Line Tools: xcode-select --install`);
  process.exit(1);
}
process.exit(result.status ?? 1);
