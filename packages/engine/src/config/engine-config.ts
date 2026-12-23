import { access, readFile } from 'node:fs/promises';
import type { ExecutableKind, StepExecutor } from '../execution/step-executor.js';
import type { GitClientFactory } from '../git/git-client.js';

/**
 * @entity engine-config
 * @holds How an engine instance is set up: the runs folder, the project root that pipeline and context paths resolve against, and optional overrides of internal collaborators for tests.
 * @invariant An engine never reads the CLI's argv or env directly; a client passes config in.
 * @dependsOn git-client, step-executor
 */
export interface EngineConfig {
  /** Folder that holds one folder per run. */
  readonly runsDir: string;
  /** Pipeline files, instructions and `file:` context resolve against this folder. */
  readonly projectRoot: string;
  readonly overrides?: EngineOverrides;
}

/** @entity engine-config */
export interface EngineOverrides {
  readonly fileSystem?: FileSystem;
  /** Opens git on a folder; the git CLI by default. */
  readonly git?: GitClientFactory;
  /** Replaces or adds step executors by kind. */
  readonly executors?: Partial<Record<ExecutableKind, StepExecutor>>;
  /** The clock for run ids and timings. */
  readonly now?: () => Date;
}

/** @entity engine-config */
export interface FileSystem {
  readText(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
}

/** The real file system (Adapter over `node:fs/promises`). */
export class NodeFileSystem implements FileSystem {
  public readText(path: string): Promise<string> {
    return readFile(path, 'utf8');
  }

  public async exists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  }
}
