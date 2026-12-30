#!/usr/bin/env node
import { CliApp } from './cli-app.js';
import { ListCommand } from './commands/list-command.js';
import { CancelCommand } from './commands/cancel-command.js';
import { NotchCommand } from './commands/notch-command.js';
import { PauseCommand } from './commands/pause-command.js';
import { RerunCommand } from './commands/rerun-command.js';
import { ResumeCommand } from './commands/resume-command.js';
import { RunCommand } from './commands/run-command.js';
import { ShowCommand } from './commands/show-command.js';
import { UiCommand } from './commands/ui-command.js';
import { ValidateCommand } from './commands/validate-command.js';

const app = new CliApp([new ValidateCommand(), new RunCommand(), new RerunCommand(), new PauseCommand(), new ResumeCommand(), new CancelCommand(), new ListCommand(), new ShowCommand(), new UiCommand(), new NotchCommand()], {
  // `npx limnos` inside a workspace runs from the package folder; INIT_CWD is where the user typed it.
  cwd: process.env['INIT_CWD'] ?? process.cwd(),
  out: text => console.log(text),
  err: text => console.error(text),
  isTTY: process.stdout.isTTY,
});

try {
  process.exitCode = await app.main(process.argv.slice(2));
} catch (error) {
  // CliApp catches command failures; this catches anything outside a command.
  console.error(`limnos: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
