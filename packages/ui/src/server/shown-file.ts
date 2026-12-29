/**
 * @mechanic shown-file
 * @responsibility Read a file a view shows only when it is within the shown limit: `stat` it first, and answer its text, its size as too large, or that it is missing; do so for a node's outputs, logs, transcript and context files, and a run's extra context copies; and stream a file raw to an HTTP response.
 * @hides The `stat` before every read (a file over the limit is never read), reading as UTF-8, and the raw response's headers (`text/plain; charset=utf-8`, `Content-Disposition: inline` with the file's name, `Content-Length`, `X-Content-Type-Options: nosniff`) over a stream, never a buffer.
 * @interface new ShownFiles(limit = MAX_SHOWN_BYTES); read(path) → {text} | {tooLarge} | {missing}; size(path) → bytes | undefined; stream(path, response, name) → whether the file was there. new NodeTexts(engine, files): output / log (runId, step, …) → the same; transcript → entries | {tooLarge} | {missing}; context → the engine-written files, each with what read found; extraContext(runId) → the run's extra context, a file copy over the limit as {tooLarge}; path(runId, step, raw file) → the file on disk a view may show, for the raw route.
 * @dependsOn ui-api-contract, engine-api
 * @rejected Reading the file and checking its length afterwards: a huge file would still be loaded into the server's memory.
 * @rejected A line-count limit: counting lines means reading the file, and a file under 1 MiB renders fine.
 */
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Engine, LogStream, StepPath, TranscriptEntry } from '@limnos/engine';
import { MAX_SHOWN_BYTES } from '../contract/ui-api-contract.js';
import type { RawFile, ShownExtraContextItem, TooLarge } from '../contract/ui-api-contract.js';

/** What a guarded read found. */
export type ShownText =
  | { readonly kind: 'text'; readonly text: string; readonly bytes: number }
  | { readonly kind: 'tooLarge'; readonly tooLarge: TooLarge }
  | { readonly kind: 'missing' };

/** Reads the files limnos shows, never one over the limit (the Guard every view's route goes through). */
export class ShownFiles {
  constructor(public readonly limit: number = MAX_SHOWN_BYTES) {}

  /** The file's text when it is at most `limit` bytes; its size when it is larger; missing when it isn't a readable file. */
  public async read(path: string): Promise<ShownText> {
    const bytes = await this.size(path);
    if (bytes === undefined) {
      return { kind: 'missing' };
    }
    if (bytes > this.limit) {
      return { kind: 'tooLarge', tooLarge: { bytes, limit: this.limit } };
    }
    try {
      return { kind: 'text', text: await readFile(path, 'utf8'), bytes };
    } catch {
      return { kind: 'missing' };
    }
  }

  /** The file's size in bytes, or undefined when it isn't a file. */
  public async size(path: string): Promise<number | undefined> {
    try {
      const info = await stat(path);
      return info.isFile() ? info.size : undefined;
    } catch {
      return undefined;
    }
  }

  /** The too-large state of a file of `bytes`, or undefined when it is within the limit. */
  public tooLarge(bytes: number): TooLarge | undefined {
    return bytes > this.limit ? { bytes, limit: this.limit } : undefined;
  }

  /** Streams the file to `response` as plain text named `name`; false (nothing sent) when it isn't a file. */
  public async stream(path: string, response: ServerResponse, name = basename(path)): Promise<boolean> {
    const bytes = await this.size(path);
    if (bytes === undefined) {
      return false;
    }
    response.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(bytes),
      'Content-Disposition': `inline; filename="${name.replace(/[^\w.-]/g, '_')}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    try {
      await pipeline(createReadStream(path), response);
    } catch {
      response.destroy();
    }
    return true;
  }
}

/** A node's transcript as a guarded read found it. */
export type ShownTranscript =
  | { readonly kind: 'entries'; readonly entries: readonly TranscriptEntry[] }
  | { readonly kind: 'tooLarge'; readonly tooLarge: TooLarge }
  | { readonly kind: 'missing' };

/** One file the engine wrote into a node's context folder, with what a guarded read found. */
export interface ShownContextFile {
  readonly label: string;
  readonly path: string;
  readonly shown: ShownText;
}

/** The engine calls NodeTexts reads through. */
export type NodeTextsEngine = Pick<Engine, 'nodeFiles' | 'readTranscript' | 'getRun'>;

/** The node files a view shows, each read through the guard (Facade over engine.nodeFiles and ShownFiles). */
export class NodeTexts {
  constructor(
    private readonly engine: NodeTextsEngine,
    public readonly files: ShownFiles = new ShownFiles(),
  ) {}

  public async output(runId: string, step: StepPath, name: string): Promise<ShownText> {
    const outputs = (await this.engine.nodeFiles(runId, step))?.outputs;
    const path = outputs !== undefined && Object.hasOwn(outputs, name) ? outputs[name] : undefined;
    return path === undefined ? { kind: 'missing' } : this.files.read(path);
  }

  public async log(runId: string, step: StepPath, stream: LogStream): Promise<ShownText> {
    const files = await this.engine.nodeFiles(runId, step);
    return files === undefined ? { kind: 'missing' } : this.files.read(files.logs[stream]);
  }

  /** The transcript (a command's logs as entries); too large when its file, or a command's logs together, are over the limit. */
  public async transcript(runId: string, step: StepPath): Promise<ShownTranscript> {
    const files = await this.engine.nodeFiles(runId, step);
    if (files === undefined) {
      return { kind: 'missing' };
    }
    const transcript = await this.files.size(files.transcript);
    const bytes = transcript ?? (await this.files.size(files.logs.stdout) ?? 0) + (await this.files.size(files.logs.stderr) ?? 0);
    const tooLarge = this.files.tooLarge(bytes);
    if (tooLarge !== undefined) {
      return { kind: 'tooLarge', tooLarge };
    }
    const entries = await this.engine.readTranscript(runId, step);
    return entries === undefined ? { kind: 'missing' } : { kind: 'entries', entries };
  }

  /** The files the engine wrote into the node's context folder; undefined when there is no such node. */
  public async context(runId: string, step: StepPath): Promise<ShownContextFile[] | undefined> {
    const files = await this.engine.nodeFiles(runId, step);
    if (files === undefined) {
      return undefined;
    }
    const shown: ShownContextFile[] = [];
    for (const file of files.context) {
      shown.push({ ...file, shown: await this.files.read(file.path) });
    }
    return shown;
  }

  /**
   * The run's extra context, each file copy read through the guard (its path is the run record's);
   * a text's note is the run record's own, so it is answered as it is. Undefined when there is no such run.
   */
  public async extraContext(runId: string): Promise<ShownExtraContextItem[] | undefined> {
    const details = await this.engine.getRun(runId);
    if (details === undefined) {
      return undefined;
    }
    const items: ShownExtraContextItem[] = [];
    for (const entry of details.run.extraContext) {
      if (entry.kind === 'text') {
        items.push({ entry, text: entry.note });
        continue;
      }
      const shown = await this.files.read(entry.path);
      items.push({ entry, ...shown.kind === 'text' ? { text: shown.text } : shown.kind === 'tooLarge' ? { tooLarge: shown.tooLarge } : {} });
    }
    return items;
  }

  /** Where a node file a view shows is on disk (the instructions file is step-review's); undefined when there is none. */
  public async path(runId: string, step: StepPath, file: Exclude<RawFile, { kind: 'instructions' }>): Promise<string | undefined> {
    const files = await this.engine.nodeFiles(runId, step);
    if (files === undefined) {
      return undefined;
    }
    switch (file.kind) {
      case 'output':
        return Object.hasOwn(files.outputs, file.name) ? files.outputs[file.name] : undefined;
      case 'log':
        return files.logs[file.stream];
      case 'transcript':
        return await this.files.size(files.transcript) !== undefined ? files.transcript : files.logs.stdout;
      case 'context':
        return files.context[file.index]?.path;
    }
  }
}
