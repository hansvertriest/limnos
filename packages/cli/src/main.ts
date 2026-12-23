#!/usr/bin/env node
import { CliApp } from './cli-app.js';
import { ValidateCommand } from './commands/validate-command.js';

const app = new CliApp([new ValidateCommand()], {
  // `npx limnos` inside a workspace runs from the package folder; INIT_CWD is where the user typed it.
  cwd: process.env['INIT_CWD'] ?? process.cwd(),
  out: text => console.log(text),
  err: text => console.error(text),
});

process.exitCode = await app.main(process.argv.slice(2));
