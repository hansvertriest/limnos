import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** The folder (relative to the project root) where uploads wait for the engine to copy them. */
export const UPLOADS_DIR = '.limnos/ui-uploads';

/** One uploaded file: its name as the browser sent it and its bytes. */
export interface Upload {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * Staged uploads: per file its path relative to the project root and the source the run records
 * for it (`upload:<original name>`, not the temp path), and `dispose` to remove them.
 */
export interface StagedUploads {
  readonly files: readonly { readonly path: string; readonly source: string }[];
  dispose(): Promise<void>;
}

/**
 * Stages uploaded extra-context files inside the project root, because the engine takes extra
 * context files as project-relative paths. Each upload gets its own folder so its name survives
 * (the engine stores the copy under that name); the caller disposes them once the engine has
 * copied them into the run.
 * @mechanic ui-http-api
 */
export class UploadStager {
  constructor(private readonly projectRoot: string) {}

  public async stage(uploads: readonly Upload[]): Promise<StagedUploads> {
    const batch = join(UPLOADS_DIR, randomBytes(6).toString('hex'));
    const dispose = () => rm(join(this.projectRoot, batch), { recursive: true, force: true });
    try {
      const files: { path: string; source: string }[] = [];
      for (const [i, upload] of uploads.entries()) {
        const name = safeName(upload.name);
        const path = join(batch, String(i), name);
        await mkdir(join(this.projectRoot, batch, String(i)), { recursive: true });
        await writeFile(join(this.projectRoot, path), upload.bytes);
        files.push({ path, source: `upload:${name}` });
      }
      return { files, dispose };
    } catch (error) {
      await dispose();
      throw error;
    }
  }
}

/** The last segment of a browser file name, never empty, `.` or `..`. */
function safeName(name: string): string {
  const base = basename(name.replace(/\\/g, '/'));
  return base === '' || base === '.' || base === '..' ? 'upload' : base;
}
