import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CliApp } from './cli-app.js';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from './support/command.js';
import { ValidateCommand } from './commands/validate-command.js';

const project = fileURLToPath(new URL('../../engine/fixtures/project', import.meta.url));

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const app = new CliApp([new ValidateCommand()], { cwd: project, out: t => (out += `${t}\n`), err: t => (err += `${t}\n`) });
  const code = await app.main(argv);
  return { code, out, err };
}

describe('limnos validate', () => {
  it('prints OK and exits 0 for a valid pipeline', async () => {
    const { code, out } = await run('validate', 'pipelines/feature-from-scope.yaml');
    expect(code).toBe(EXIT_OK);
    expect(out).toMatch(/^OK {2}pipelines\/feature-from-scope\.yaml {2}\(feature-from-scope: 7 steps, repos frontend, backend\)/);
  });

  it('prints typed errors with YAML paths and positions and exits 1', async () => {
    const { code, out } = await run('validate', 'pipelines/invalid-schema.yaml');
    expect(code).toBe(EXIT_FAILED);
    expect(out).toContain('FAILED  pipelines/invalid-schema.yaml');
    expect(out).toContain('pipelines/invalid-schema.yaml:9:14  steps[0].timeout  unsupported-key');
    expect(out).toContain('steps[1].context  command-context');
  });

  it('prints the engine result as JSON with --json', async () => {
    const failed = await run('validate', 'pipelines/invalid-references.yaml', '--json');
    expect(failed.code).toBe(EXIT_FAILED);
    const parsed = JSON.parse(failed.out) as { ok: boolean; errors: { code: string; path: string }[] };
    expect(parsed.ok).toBe(false);
    expect(parsed.errors).toContainEqual(expect.objectContaining({ code: 'forward-reference', path: 'steps[0].context[0].step' }));

    const ok = await run('validate', 'pipelines/feature-from-scope.yaml', '--json');
    expect(JSON.parse(ok.out)).toMatchObject({ ok: true, pipeline: { name: 'feature-from-scope' } });
  });

  it('prints one line and exits 1 when a command throws', async () => {
    let err = '';
    const throwing = { ...new ValidateCommand(), name: 'validate', usage: 'validate', summary: '', options: {}, execute: () => Promise.reject(new Error('disk on fire')) };
    const app = new CliApp([throwing], { cwd: project, out: () => undefined, err: t => (err += `${t}\n`) });
    expect(await app.main(['validate'])).toBe(EXIT_FAILED);
    expect(err).toBe('limnos validate: disk on fire\n');
  });

  it('exits 2 on usage errors', async () => {
    expect((await run('validate')).code).toBe(EXIT_USAGE);
    expect((await run('validate', 'a.yaml', '--nope')).code).toBe(EXIT_USAGE);
    expect((await run('frobnicate')).code).toBe(EXIT_USAGE);
    expect((await run()).code).toBe(EXIT_USAGE);
  });
});
