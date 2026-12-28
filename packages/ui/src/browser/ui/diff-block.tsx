/** A unified diff, line by line: file headers, hunk headers, added and removed lines marked. */
export function DiffBlock({ diff, label }: { readonly diff: string; readonly label?: string }) {
  const lines = diff.replace(/\n$/, '').split('\n');
  return (
    <pre class="dfb" aria-label={label ?? 'diff'}>
      {lines.map((line, i) => <span key={i} class={lineClass(line)}>{line === '' ? ' ' : line}{'\n'}</span>)}
    </pre>
  );
}

function lineClass(line: string): string {
  if (line.startsWith('+++ ') || line.startsWith('--- ')) {
    return 'dff';
  }
  if (line.startsWith('@@')) {
    return 'dfh';
  }
  if (line.startsWith('+')) {
    return 'dfa';
  }
  return line.startsWith('-') ? 'dfd' : '';
}
