/** @mechanic suggested-pipeline */

/** A diff that doesn't parse or doesn't apply, with the reason. */
export class DiffRejected extends Error {}

interface Hunk {
  readonly header: string;
  readonly oldStart: number;
  /** The hunk's lines without their marker: ' ' context, '-' removed, '+' added. */
  readonly lines: readonly { readonly t: ' ' | '-' | '+'; readonly text: string }[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Applies a unified diff of one file to its text. Hunks are found by their context and removed
 * lines, at the line their header names or the nearest place after the previous hunk, so a diff
 * made against an earlier version still applies when lines moved, and is refused when the lines it
 * changes are no longer there. `--- /dev/null` makes a new file from '', and is refused on a text that
 * isn't empty: it would prepend to a file that already exists. Throws {@link DiffRejected}.
 */
export function applyUnifiedDiff(text: string, diff: string, target: string): string {
  const hunks = parseDiff(diff, target);
  if (createsFile(diff) && text !== '') {
    throw new DiffRejected(`the diff makes ${target} as a new file (\`--- /dev/null\`), but ${target} already exists`);
  }
  const endsWithNewline = text === '' || text.endsWith('\n');
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n').map(line => line.replace(/\r$/, ''));
  const out: string[] = [];
  let cursor = 0;
  hunks.forEach((hunk, index) => {
    const old = hunk.lines.filter(l => l.t !== '+').map(l => l.text);
    const at = find(lines, old, cursor, Math.max(hunk.oldStart - 1, 0));
    if (at === undefined) {
      throw new DiffRejected(`hunk ${index + 1} (${hunk.header}) does not apply to ${target}: its lines are not there${index > 0 ? ' after the hunk before it' : ''}`);
    }
    out.push(...lines.slice(cursor, at));
    out.push(...hunk.lines.filter(l => l.t !== '-').map(l => l.text));
    cursor = at + old.length;
  });
  out.push(...lines.slice(cursor));
  return out.length === 0 ? '' : `${out.join('\n')}${endsWithNewline ? '\n' : ''}`;
}

/** Whether a diff makes a new file (`--- /dev/null`, or only additions from line 0). */
export function createsFile(diff: string): boolean {
  return /^--- \/dev\/null\s*$/m.test(diff);
}

function parseDiff(diff: string, target: string): Hunk[] {
  const hunks: { header: string; oldStart: number; oldCount: number; lines: { t: ' ' | '-' | '+'; text: string }[] }[] = [];
  for (const raw of diff.replace(/\r\n/g, '\n').split('\n')) {
    if (raw.startsWith('--- ') || raw.startsWith('+++ ')) {
      const named = raw.slice(4).trim().replace(/\t.*$/, '');
      if (named !== '/dev/null' && hunks.length === 0 && stripPrefix(named) !== target) {
        throw new DiffRejected(`the diff is of ${stripPrefix(named)}, not of ${target}`);
      }
      if (hunks.length === 0) {
        continue;
      }
    }
    const header = HUNK_HEADER.exec(raw);
    if (header !== null) {
      hunks.push({ header: raw.replace(/ @@.*$/, ' @@'), oldStart: Number(header[1]), oldCount: header[2] === undefined ? 1 : Number(header[2]), lines: [] });
      continue;
    }
    const hunk = hunks.at(-1);
    if (hunk === undefined) {
      continue;
    }
    if (raw.startsWith('\\')) {
      continue;
    }
    const marker = raw[0];
    if (marker === ' ' || marker === '-' || marker === '+') {
      hunk.lines.push({ t: marker, text: raw.slice(1) });
    } else if (raw === '') {
      // An editor may strip the space of an empty context line.
      hunk.lines.push({ t: ' ', text: '' });
    } else {
      throw new DiffRejected(`line "${raw.slice(0, 60)}" of the diff is not part of a hunk (each line starts with a space, - or +)`);
    }
  }
  // A blank line at a hunk's end beyond its header's count is the diff text's, not an empty context line.
  for (const hunk of hunks) {
    while (hunk.lines.at(-1)?.t === ' ' && hunk.lines.at(-1)?.text === '' && oldLines(hunk) > hunk.oldCount) {
      hunk.lines.pop();
    }
  }
  if (hunks.length === 0) {
    throw new DiffRejected('the diff has no hunks (`@@ -<line>,<count> +<line>,<count> @@`)');
  }
  if (hunks.every(h => h.lines.every(l => l.t === ' '))) {
    throw new DiffRejected('the diff changes nothing');
  }
  return hunks;
}

function oldLines(hunk: { readonly lines: readonly { readonly t: string }[] }): number {
  return hunk.lines.filter(l => l.t !== '+').length;
}

function stripPrefix(path: string): string {
  return path.replace(/^[ab]\//, '');
}

/** Where `old` starts in `lines`, at or after `from`: the match nearest `hint`. */
function find(lines: readonly string[], old: readonly string[], from: number, hint: number): number | undefined {
  if (old.length === 0) {
    return Math.min(Math.max(hint, from), lines.length);
  }
  let best: number | undefined;
  for (let at = from; at + old.length <= lines.length; at++) {
    if (old.every((line, i) => lines[at + i] === line) && (best === undefined || Math.abs(at - hint) < Math.abs(best - hint))) {
      best = at;
    }
  }
  return best;
}

/** The largest before × after line count {@link createUnifiedDiff} compares line by line. */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * A unified diff of one file from `before` to `after` (`--- a/<path>`, `+++ b/<path>`), with three
 * lines of context; '' when they are the same. A new file (`before` undefined) diffs from /dev/null.
 */
export function createUnifiedDiff(before: string | undefined, after: string, path: string, context = 3): string {
  if (before === after) {
    return '';
  }
  const a = splitLines(before ?? '');
  const b = splitLines(after);
  const ops = lineOps(a, b);
  const hunks: string[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i]?.t === ' ') {
      i++;
      continue;
    }
    let start = i;
    let leading = 0;
    while (start > 0 && leading < context && ops[start - 1]?.t === ' ') {
      start--;
      leading++;
    }
    let end = i;
    // Grow the hunk while the next change is within two contexts of the last one.
    for (;;) {
      while (end < ops.length && ops[end]?.t !== ' ') {
        end++;
      }
      let gap = 0;
      while (end + gap < ops.length && ops[end + gap]?.t === ' ') {
        gap++;
      }
      if (end + gap < ops.length && gap <= context * 2) {
        end += gap;
        continue;
      }
      end += Math.min(gap, context);
      break;
    }
    const slice = ops.slice(start, end);
    const first = ops[start];
    const oldStart = (first?.a ?? 0) + 1;
    const newStart = (first?.b ?? 0) + 1;
    const oldCount = slice.filter(op => op.t !== '+').length;
    const newCount = slice.filter(op => op.t !== '-').length;
    hunks.push(`@@ -${oldCount === 0 ? oldStart - 1 : oldStart},${oldCount} +${newCount === 0 ? newStart - 1 : newStart},${newCount} @@`);
    hunks.push(...slice.map(op => `${op.t}${op.text}`));
    i = end;
  }
  return [`--- ${before === undefined ? '/dev/null' : `a/${path}`}`, `+++ b/${path}`, ...hunks, ''].join('\n');
}

function splitLines(text: string): string[] {
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

/** Each line as kept, removed or added, with its index on each side (an LCS, trimmed of the common ends). */
function lineOps(a: readonly string[], b: readonly string[]): { t: ' ' | '-' | '+'; text: string; a: number; b: number }[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    head++;
  }
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    tail++;
  }
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const ops: { t: ' ' | '-' | '+'; text: string; a: number; b: number }[] = [];
  for (let k = 0; k < head; k++) {
    ops.push({ t: ' ', text: a[k] ?? '', a: k, b: k });
  }
  const n = midA.length;
  const m = midB.length;
  if (n * m > MAX_DIFF_CELLS) {
    midA.forEach((text, k) => ops.push({ t: '-', text, a: head + k, b: head }));
    midB.forEach((text, k) => ops.push({ t: '+', text, a: head + n, b: head + k }));
  } else {
    // lcs[x][y]: the longest common subsequence of midA[x..] and midB[y..].
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let x = n - 1; x >= 0; x--) {
      for (let y = m - 1; y >= 0; y--) {
        const row = lcs[x];
        const next = lcs[x + 1];
        if (row !== undefined && next !== undefined) {
          row[y] = midA[x] === midB[y] ? (next[y + 1] ?? 0) + 1 : Math.max(next[y] ?? 0, row[y + 1] ?? 0);
        }
      }
    }
    let x = 0;
    let y = 0;
    while (x < n || y < m) {
      if (x < n && y < m && midA[x] === midB[y]) {
        ops.push({ t: ' ', text: midA[x] ?? '', a: head + x, b: head + y });
        x++;
        y++;
      } else if (x < n && (y === m || (lcs[x + 1]?.[y] ?? 0) >= (lcs[x]?.[y + 1] ?? 0))) {
        ops.push({ t: '-', text: midA[x] ?? '', a: head + x, b: head + y });
        x++;
      } else {
        ops.push({ t: '+', text: midB[y] ?? '', a: head + x, b: head + y });
        y++;
      }
    }
  }
  for (let k = 0; k < tail; k++) {
    ops.push({ t: ' ', text: a[a.length - tail + k] ?? '', a: a.length - tail + k, b: b.length - tail + k });
  }
  return ops;
}
