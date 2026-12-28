/**
 * Viewed marks of review-store, kept in localStorage per run and repo (no server storage), plus a
 * small per-run progress record the runs list reads for its badge without asking the server.
 * @mechanic review-store
 */
import type { ReviewProgress } from '../presentation/review-presentation';

/** The part of `Storage` the marks use, so tests pass a Map-backed fake. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const PREFIX = 'limnos.review';

/** Reads and writes viewed marks; a broken or missing store (private mode) degrades to no marks. */
export class ReviewMarks {
  constructor(private readonly store: KeyValueStore | null = ReviewMarks.local()) {}

  /** File path → the diff fingerprint it was viewed at. */
  public read(runId: string, repo: string): Record<string, string> {
    const value = this.load(`${PREFIX}.viewed:${runId}:${repo}`);
    return isStringRecord(value) ? value : {};
  }

  public write(runId: string, repo: string, marks: Readonly<Record<string, string>>): void {
    this.save(`${PREFIX}.viewed:${runId}:${repo}`, marks);
  }

  public progress(runId: string): ReviewProgress | null {
    const value = this.load(`${PREFIX}.progress:${runId}`);
    if (typeof value !== 'object' || value === null || typeof (value as ReviewProgress).repos !== 'number') {
      return null;
    }
    return value as ReviewProgress;
  }

  /** Records a repo's viewed and total files; `repos` is how many repos the run has changes in. */
  public recordProgress(runId: string, repos: number, repo: string, counts: { readonly viewed: number; readonly total: number }): void {
    const previous = this.progress(runId);
    this.save(`${PREFIX}.progress:${runId}`, { repos, files: { ...previous?.files ?? {}, [repo]: counts } } satisfies ReviewProgress);
  }

  private load(key: string): unknown {
    try {
      const raw = this.store?.getItem(key) ?? null;
      return raw === null ? null : JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }

  private save(key: string, value: unknown): void {
    try {
      this.store?.setItem(key, JSON.stringify(value));
    } catch {
      // Full or private storage: the marks last for this page only.
    }
  }

  private static local(): KeyValueStore | null {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
      return null;
    }
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && Object.values(value).every(v => typeof v === 'string');
}
