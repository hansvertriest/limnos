/**
 * @mechanic output-presentation
 * @responsibility Decide how one step output is shown, per type, as a plan the output view renders.
 * @hides Pure functions. Hides the view per type (md and summary: rendered markdown with a line gutter mapping each block to its source lines (a table row by row) and a contents row of its headings, sticky from a length on; slices: cards with a Readable | JSON switch; json: a fold tree open two levels deep; untyped: plain text with line numbers), parsing and the fallback to plain text when an output doesn't parse as its type, which lines take comments (md and summary only), the empty-state wording (loading, output missing, step has no outputs, step didn't run), and the How it was made tab's sections and labels.
 * @interface outputPlan(type, text) → render plan (blocks with source line ranges, contents, or cards, or a fold tree); tableGroups(rows), for a phone the rows of each wide table together; commentableLines(plan); outputState(node, output?) → state and its words; provenanceSections(step provenance) → sections.
 * @dependsOn ui-api-contract, node-presentation
 * @rejected Deciding this inside the output components: line anchors for comments and the gutter must agree, and only pure functions are tested without a browser.
 */
import { COMMENTABLE_OUTPUT_TYPES } from '../../contract/ui-api-contract';
import type { ProvenanceContextFile, StepOutputEntry, StepOutputReader, StepOutputType, StepProvenance, StepReviewNode, TooLarge } from '../../contract/ui-api-contract';
import { formatDuration, formatUsd } from './node-presentation';

// ---- markdown ---------------------------------------------------------------------------------

/** One gutter row of rendered markdown: its kind, its text and the source lines it stands for (1-based). */
export interface MarkdownRow {
  readonly kind: 'h1' | 'h2' | 'h3' | 'p' | 'li' | 'code' | 'quote' | 'rule' | 'tr';
  /** The source line the gutter shows, the one a comment anchors to. */
  readonly line: number;
  /** The last source line it stands for (a paragraph's lines joined). */
  readonly endLine: number;
  readonly text: string;
  /** A list item's depth (0 at the margin) and whether it is numbered. */
  readonly depth?: number;
  readonly ordered?: boolean;
  /** A table row's cells (raw inline text), whether it is the header row, and the table's column count. */
  readonly cells?: readonly string[];
  readonly header?: boolean;
  readonly columns?: number;
}

/** Rows that show together: those of one wide table (`columns` is its width), or any others. */
export interface RowGroup {
  readonly columns?: number;
  readonly rows: readonly MarkdownRow[];
}

/** From this many columns on a table is wider than a phone, so its rows scroll sideways together. */
const WIDE_TABLE_COLUMNS = 4;

/** The rows with those of each wide table grouped, in order: a header row starts a table of its own. */
export function tableGroups(rows: readonly MarkdownRow[]): readonly RowGroup[] {
  const groups: { columns?: number; rows: MarkdownRow[] }[] = [];
  for (const row of rows) {
    const columns = row.kind === 'tr' && (row.columns ?? 0) >= WIDE_TABLE_COLUMNS ? row.columns : undefined;
    const last = groups.at(-1);
    if (last === undefined || last.columns !== columns || (columns !== undefined && row.header === true)) {
      groups.push({ ...columns !== undefined ? { columns } : {}, rows: [row] });
    } else {
      last.rows.push(row);
    }
  }
  return groups;
}

/** One heading of the contents row. */
export interface ContentsEntry {
  readonly level: 1 | 2 | 3;
  readonly text: string;
  readonly line: number;
}

/**
 * Inline markdown as spans: plain text, `code`, **bold** or *italics*. `text` is always the span's
 * plain text; bold and italics that hold markup of their own (code, or the other emphasis) also
 * carry it as `children`.
 */
export interface InlineSpan {
  readonly kind: 'text' | 'code' | 'b' | 'i';
  readonly text: string;
  readonly children?: readonly InlineSpan[];
}

/** A slice of a slice list, as a card shows it. */
export interface SliceCard {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly repos: readonly string[];
  readonly acceptance: readonly string[];
  readonly dependsOn: readonly string[];
}

/** One node of a JSON fold tree: a folded or open object or array, or a leaf. */
export type JsonNode =
  | {
    readonly kind: 'object' | 'array';
    /** Its key in its parent (an index for an array item); none at the root. */
    readonly key?: string;
    readonly children: readonly JsonNode[];
    /** Open when the output opens: the first two levels. */
    readonly open: boolean;
    /** `3 keys`, `2 items`: what a fold shows. */
    readonly count: string;
  }
  | {
    readonly kind: 'leaf';
    readonly key?: string;
    /** The value as JSON writes it. */
    readonly value: string;
    readonly type: 'string' | 'number' | 'boolean' | 'null';
  };

/** How one output is shown. `note` says why an output shows as text instead of its type. */
export type OutputPlan =
  | { readonly kind: 'markdown'; readonly rows: readonly MarkdownRow[]; readonly contents: readonly ContentsEntry[]; readonly stickyContents: boolean }
  | { readonly kind: 'slices'; readonly cards: readonly SliceCard[]; readonly tree: JsonNode }
  | { readonly kind: 'json'; readonly tree: JsonNode }
  | { readonly kind: 'text'; readonly lines: readonly string[]; readonly note?: string };

/** From this many source lines on, a markdown output's contents row sticks to the top. */
export const STICKY_CONTENTS_FROM = 40;

/** How many levels of a JSON output are open when it opens. */
export const JSON_OPEN_LEVELS = 2;

/** The render plan of an output of a type. */
export function outputPlan(type: StepOutputType, text: string): OutputPlan {
  switch (type) {
    case 'md':
    case 'summary':
      return markdownPlan(text);
    case 'slices':
      return slicesPlan(text);
    case 'json':
      return jsonPlan(text);
    case 'text':
      return { kind: 'text', lines: sourceLines(text) };
  }
}

/** The source lines a comment can anchor to: each markdown row's line; none for other plans. */
export function commentableLines(plan: OutputPlan): readonly number[] {
  return plan.kind === 'markdown' ? plan.rows.map(row => row.line) : [];
}

/** Whether an output type takes line comments. */
export function takesComments(type: StepOutputType): boolean {
  return COMMENTABLE_OUTPUT_TYPES.includes(type);
}

function sourceLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  // A file's final newline doesn't make an extra, empty line.
  if (lines.length > 1 && lines.at(-1) === '') {
    lines.pop();
  }
  return lines;
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_DIVIDER = /^\s*\|(\s*:?-+:?\s*\|)+\s*$/;

/** A table row's cells: split on `|` outside code spans, an escaped `\|` kept as text. */
function tableCells(line: string): string[] {
  const inner = line.trim().slice(1, -1);
  const cells: string[] = [];
  let cell = '';
  let inCode = false;
  for (let k = 0; k < inner.length; k += 1) {
    const ch = inner[k] ?? '';
    if (ch === '\\' && inner[k + 1] === '|') {
      cell += '|';
      k += 1;
    } else if (ch === '`') {
      inCode = !inCode;
      cell += ch;
    } else if (ch === '|' && !inCode) {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function markdownPlan(text: string): OutputPlan {
  const lines = sourceLines(text);
  const rows: MarkdownRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const number = i + 1;
    if (FENCE.test(line)) {
      // The fences themselves get no row: the gutter shows the code's own line numbers.
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i] ?? '')) {
        rows.push({ kind: 'code', line: i + 1, endLine: i + 1, text: lines[i] ?? '' });
        i += 1;
      }
      i += 1;
      continue;
    }
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      const level = Math.min(heading[1]?.length ?? 1, 3);
      rows.push({ kind: level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3', line: number, endLine: number, text: heading[2] ?? '' });
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      rows.push({ kind: 'rule', line: number, endLine: number, text: '' });
      i += 1;
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item !== null) {
      rows.push({
        kind: 'li', line: number, endLine: number, text: item[3] ?? '',
        depth: Math.floor((item[1]?.replace(/\t/g, '  ').length ?? 0) / 2), ordered: /\d/.test(item[2] ?? ''),
      });
      i += 1;
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_DIVIDER.test(lines[i + 1] ?? '')) {
      // A table: one row per source line, so each line keeps its gutter number; the divider gets none.
      const header = tableCells(line);
      const columns = header.length;
      rows.push({ kind: 'tr', line: number, endLine: number, text: header.join(' | '), cells: header, header: true, columns });
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i] ?? '')) {
        const cells = tableCells(lines[i] ?? '');
        const fitted = Array.from({ length: columns }, (_, c) => cells[c] ?? '');
        rows.push({ kind: 'tr', line: i + 1, endLine: i + 1, text: fitted.join(' | '), cells: fitted, columns });
        i += 1;
      }
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote !== null) {
      rows.push({ kind: 'quote', line: number, endLine: number, text: quote[1] ?? '' });
      i += 1;
      continue;
    }
    // A paragraph: its lines up to a blank line or another block, joined into one row.
    const paragraph: string[] = [];
    while (i < lines.length) {
      const next = lines[i] ?? '';
      if (next.trim() === '' || (paragraph.length > 0 && startsBlock(next))) {
        break;
      }
      paragraph.push(next.trim());
      i += 1;
    }
    rows.push({ kind: 'p', line: number, endLine: number + paragraph.length - 1, text: paragraph.join(' ') });
  }
  const contents = rows.flatMap((row): ContentsEntry[] => row.kind === 'h1' || row.kind === 'h2' || row.kind === 'h3'
    ? [{ level: row.kind === 'h1' ? 1 : row.kind === 'h2' ? 2 : 3, text: inlineSpans(row.text).map(span => span.text).join(''), line: row.line }]
    : []);
  return { kind: 'markdown', rows, contents, stickyContents: lines.length >= STICKY_CONTENTS_FROM && contents.length > 1 };
}

function startsBlock(line: string): boolean {
  return TABLE_ROW.test(line) || HEADING.test(line) || FENCE.test(line) || LIST_ITEM.test(line) || QUOTE.test(line) || RULE.test(line);
}

// Inline tokens. Emphasis content tries a code span first, so a `*` or `_` inside code doesn't end it.
const CODE = '`[^`]+`';
const STAR_I = `\\*(?![*\\s])(?:${CODE}|[^*])+\\*`;
const STAR_B = `\\*\\*(?:${CODE}|${STAR_I}|[^*])+\\*\\*`;
const INLINE = new RegExp([
  CODE,
  STAR_B,
  `(?<![\\p{L}\\p{N}])__(?:${CODE}|[^_])+__(?![\\p{L}\\p{N}])`,
  `\\*(?![*\\s])(?:${CODE}|${STAR_B}|[^*])+\\*`,
  `(?<![\\p{L}\\p{N}_])_(?![_\\s])(?:${CODE}|[^_])+_(?![\\p{L}\\p{N}_])`,
].join('|'), 'gu');

/**
 * Inline markdown as spans: `code`, **bold**, *italics* (or _italics_); no HTML passes through.
 * Underscores emphasise only with no letter or digit on either side, so `my_file_name.ts` stays as written.
 * Emphasis may hold code spans (even ones with `*` or `_` in them) and the other emphasis; code holds none.
 */
export function inlineSpans(text: string): readonly InlineSpan[] {
  const spans: InlineSpan[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const token = match[0];
    if (match.index > last) {
      spans.push({ kind: 'text', text: text.slice(last, match.index) });
    }
    if (token.startsWith('`')) {
      spans.push({ kind: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**') || token.startsWith('__')) {
      spans.push(emphasis('b', token.slice(2, -2)));
    } else {
      spans.push(emphasis('i', token.slice(1, -1)));
    }
    last = match.index + token.length;
  }
  if (last < text.length) {
    spans.push({ kind: 'text', text: text.slice(last) });
  }
  return spans;
}

/** A bold or italic span; its inner markup, if any, as children. */
function emphasis(kind: 'b' | 'i', inner: string): InlineSpan {
  const children = inlineSpans(inner);
  const only = children[0];
  if (children.length === 1 && only?.kind === 'text') {
    return { kind, text: inner };
  }
  return { kind, text: children.map(span => span.text).join(''), children };
}

// ---- slices and json --------------------------------------------------------------------------

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function slicesPlan(text: string): OutputPlan {
  const parsed = parseJson(text);
  const list = parsed.ok && isRecord(parsed.value) ? parsed.value['slices'] : undefined;
  if (!parsed.ok || !Array.isArray(list) || !list.every(slice => isRecord(slice) && typeof slice['id'] === 'string')) {
    return { kind: 'text', lines: sourceLines(text), note: "This doesn't read as a slice list, so it shows as text." };
  }
  const cards = (list as Record<string, unknown>[]).map((slice): SliceCard => ({
    id: String(slice['id']),
    title: typeof slice['title'] === 'string' ? slice['title'] : String(slice['id']),
    description: typeof slice['description'] === 'string' ? slice['description'] : '',
    repos: strings(slice['repos']),
    acceptance: strings(slice['acceptance']),
    dependsOn: strings(slice['dependsOn']),
  }));
  return { kind: 'slices', cards, tree: jsonTree(parsed.value, 0) };
}

function jsonPlan(text: string): OutputPlan {
  const parsed = parseJson(text);
  return parsed.ok
    ? { kind: 'json', tree: jsonTree(parsed.value, 0) }
    : { kind: 'text', lines: sourceLines(text), note: "This isn't valid JSON, so it shows as text." };
}

function jsonTree(value: unknown, depth: number, key?: string): JsonNode {
  const keyed = key !== undefined ? { key } : {};
  if (Array.isArray(value)) {
    return { kind: 'array', ...keyed, children: value.map((item, i) => jsonTree(item, depth + 1, String(i))), open: depth < JSON_OPEN_LEVELS, count: count(value.length, 'item') };
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    return { kind: 'object', ...keyed, children: entries.map(([k, v]) => jsonTree(v, depth + 1, k)), open: depth < JSON_OPEN_LEVELS, count: count(entries.length, 'key') };
  }
  const type = value === null ? 'null' : typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'null';
  return { kind: 'leaf', ...keyed, value: JSON.stringify(value) ?? 'null', type };
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

// ---- state ------------------------------------------------------------------------------------

/** Whether an output can be shown, and if not, the words its empty state says. */
export type OutputAvailability =
  | { readonly kind: 'ready' }
  | { readonly kind: 'missing' | 'no-outputs' | 'didnt-run' | 'too-large'; readonly title: string; readonly text: string };

/** Whether the output picked of a node can be shown, and the words for when it can't. */
export function outputState(node: Pick<StepReviewNode, 'label' | 'status'> & { readonly outputs: readonly unknown[] }, output: Pick<StepOutputEntry, 'name' | 'exists' | 'tooLarge'> | undefined): OutputAvailability {
  if (node.status === 'pending' || node.status === 'skipped' || node.status === 'running') {
    const why = node.status === 'running' ? 'is still running' : node.status === 'skipped' ? 'was skipped' : "hasn't run";
    return { kind: 'didnt-run', title: "Step didn't run", text: `${node.label} ${why}, so it has no outputs to review yet.` };
  }
  if (node.outputs.length === 0 || output === undefined) {
    return { kind: 'no-outputs', title: 'Step has no outputs', text: `${node.label} declares no outputs. Its changes, if any, are in the PRs.` };
  }
  if (!output.exists) {
    const when = node.status === 'failed' ? 'It failed before writing it.' : 'It finished without writing it.';
    return { kind: 'missing', title: 'Output missing', text: `${node.label} declares ${output.name}, but there is no such file. ${when}` };
  }
  if (output.tooLarge !== undefined) {
    return tooLargeAvailability(output.tooLarge);
  }
  return { kind: 'ready' };
}

/** The state of an output over the shown limit: it isn't read, viewed or commented, only opened raw. */
export function tooLargeAvailability(tooLarge: TooLarge): { readonly kind: 'too-large'; readonly title: string; readonly text: string } {
  return { kind: 'too-large' as const, title: 'Too large to show', text: `${formatSize(tooLarge.bytes)} (limit ${formatSize(tooLarge.limit)})` };
}

/** `Too large to show: 4.2 MB (limit 1 MB)`: what every view says of a file over the shown limit. */
export function tooLargeText(tooLarge: TooLarge): string {
  const words = tooLargeAvailability(tooLarge);
  return `${words.title}: ${words.text}`;
}

/** The words of the states the store adds: loading, and a load that failed. */
export const LOADING_WORDS = { title: 'Loading', text: 'Reading the output…' } as const;
export function loadErrorWords(message: string): { readonly title: string; readonly text: string } {
  return { title: "Couldn't load the output", text: message };
}

// ---- how it was made --------------------------------------------------------------------------

/** One reader of an output, worded. */
export interface ReaderRow {
  readonly path: string;
  readonly label: string;
  /** `reads it as context`, `fills a template with it`, `runs a slice per item`. */
  readonly how: string;
  readonly prs: readonly string[];
}

/** One section of the How it was made tab, in the order it shows. */
export type ProvenanceSection =
  | { readonly kind: 'prompt'; readonly title: string; readonly note: string; readonly text: string }
  | { readonly kind: 'command'; readonly title: string; readonly note: string; readonly text: string }
  | { readonly kind: 'instructions'; readonly title: string; readonly path: string; readonly text?: string; readonly tooLarge?: TooLarge }
  | { readonly kind: 'context'; readonly title: string; readonly files: readonly ProvenanceContextFile[] }
  | { readonly kind: 'facts'; readonly title: string; readonly rows: readonly { readonly label: string; readonly value: string }[]; readonly note?: string }
  | { readonly kind: 'readers'; readonly title: string; readonly outputs: readonly { readonly name: string; readonly readers: readonly ReaderRow[] }[] }
  | { readonly kind: 'transcript'; readonly title: string; readonly path: string };

const HOW: Readonly<Record<StepOutputReader['how'], string>> = {
  context: 'reads it as context',
  template: 'fills a template with it',
  foreach: 'runs a slice per item',
};

/** The sections of the How it was made tab: what a node ran with, what it cost, and who read its outputs. */
export function provenanceSections(provenance: StepProvenance): readonly ProvenanceSection[] {
  const sections: ProvenanceSection[] = [];
  if (provenance.prompt !== undefined) {
    sections.push({ kind: 'prompt', title: 'Prompt', note: 'as written in the pipeline', text: provenance.prompt });
  }
  if (provenance.command !== undefined) {
    sections.push({ kind: 'command', title: 'Command', note: 'as written in the pipeline', text: provenance.command });
  }
  if (provenance.instructions !== undefined) {
    sections.push({ kind: 'instructions', title: 'Instructions', path: provenance.instructions.path, ...provenance.instructions.text !== undefined ? { text: provenance.instructions.text } : {}, ...provenance.instructions.tooLarge !== undefined ? { tooLarge: provenance.instructions.tooLarge } : {} });
  }
  if (provenance.kind === 'agent' || provenance.context.length > 0) {
    sections.push({ kind: 'context', title: 'Context bundle', files: provenance.context });
  }
  const settings = [
    { label: 'Model', value: provenance.model },
    { label: 'Tools', value: provenance.tools === undefined ? undefined : provenance.tools.length === 0 ? 'none' : provenance.tools.join(', ') },
    { label: 'Permission mode', value: provenance.permissionMode },
    { label: 'Max turns', value: provenance.maxTurns === undefined ? undefined : String(provenance.maxTurns) },
  ].filter((row): row is { label: string; value: string } => row.value !== undefined && row.value !== '');
  if (settings.length > 0) {
    sections.push({ kind: 'facts', title: 'Settings', rows: settings });
  }
  const cost = [
    { label: 'Cost', value: formatUsd(provenance.costUsd) },
    { label: 'Turns', value: provenance.turns === undefined ? '' : String(provenance.turns) },
    { label: 'Duration', value: formatDuration(provenance.durationMs) },
  ].filter(row => row.value !== '');
  if (cost.length > 0 || provenance.reusedFrom !== undefined) {
    sections.push({
      kind: 'facts', title: 'Cost', rows: cost,
      ...provenance.reusedFrom !== undefined ? { note: `Reused from run ${provenance.reusedFrom}: this run didn't run it again, these are that run's numbers.` } : {},
    });
  }
  sections.push({
    kind: 'readers',
    title: 'Read by',
    outputs: provenance.outputs.map(output => ({
      name: output.name,
      readers: output.readers.map(reader => ({ path: reader.path, label: reader.label, how: HOW[reader.how], prs: reader.prs })),
    })),
  });
  sections.push({ kind: 'transcript', title: 'Transcript', path: provenance.transcript });
  return sections;
}

/** The fact line of the output header: `md · 4.2 KB`. */
export function outputFacts(output: Pick<StepOutputEntry, 'type' | 'size'>): string {
  return output.size === undefined ? output.type : `${output.type} · ${formatSize(output.size)}`;
}

/**
 * `812 B`, `4.2 KB`, `1.4 MB`: rounded up to the tenth, so a size just over a limit never reads as the limit
 * (`1.1 MB (limit 1 MB)`, not `1 MB (limit 1 MB)`).
 */
export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${tenthsUp(bytes / 1024).toFixed(1)} KB`;
  }
  return `${tenthsUp(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}

/** `value` rounded up to one decimal; the tolerance keeps float noise (4.2 × 1 MiB) from adding a tenth. */
function tenthsUp(value: number): number {
  return Math.ceil(value * 10 - 1e-9) / 10;
}
