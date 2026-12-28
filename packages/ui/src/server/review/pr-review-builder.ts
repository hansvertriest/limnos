import { routeLabel } from 'dyffle';
import type { DiffFile, Hunk, Index, SymbolNode } from 'dyffle';
import type {
  ReviewCheckCounts,
  ReviewFile,
  ReviewFinding,
  ReviewHunk,
  ReviewRepoFinding,
  ReviewSymbol,
  ReviewSymbolRef,
} from '../../contract/ui-api-contract.js';
import type { FileLines } from './line-attribution.js';

/** Puts node paths in run order. */
export type StepOrder = (steps: Iterable<string>) => string[];

/** What a PR's review is built from: the diff, its line attribution, and dyffle's merged index when ready. */
export interface PrReviewInput {
  readonly diff: readonly DiffFile[];
  /** Line attribution per file path (the head-side path). */
  readonly lines: ReadonlyMap<string, FileLines>;
  readonly order: StepOrder;
  readonly index?: Index;
}

/**
 * Builds a PR's files, symbols and findings from the diff and dyffle's merged index (Builder).
 * Without an index it is the plain diff, still attributed to steps. Pure: no I/O.
 */
export class PrReviewBuilder {
  private readonly nodes: ReadonlyMap<string, SymbolNode>;
  private readonly findings = new Map<string, ReviewFinding[]>();

  constructor(private readonly input: PrReviewInput) {
    this.nodes = new Map((input.index?.nodes ?? []).map(node => [node.id, node]));
    if (input.index?.checks !== undefined) {
      this.collectFindings(input.index);
    }
  }

  public files(): ReviewFile[] {
    const indexFiles = new Map((this.input.index?.files ?? []).map(file => [file.path, file]));
    const changed = [...this.nodes.values()].filter(node => node.change !== undefined);
    return [...this.input.diff]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map((file): ReviewFile => {
        const lines = this.input.lines.get(file.path);
        const sections = indexFiles.get(file.path)?.change?.sections;
        const symbols = changed
          .filter(node => node.file === file.path || (file.oldPath !== undefined && node.file === file.oldPath))
          .sort((a, b) => this.rangeOf(a)[0] - this.rangeOf(b)[0])
          .map(node => this.symbol(node, lines));
        return {
          path: file.path,
          ...file.oldPath !== undefined ? { oldPath: file.oldPath } : {},
          status: file.status,
          binary: file.binary,
          additions: file.additions,
          deletions: file.deletions,
          steps: this.input.order(lines?.steps ?? []),
          hunks: this.hunks(file.hunks, lines),
          symbols,
          ...sections !== undefined && sections.length > 0 ? { sections: sections.map(section => ({ name: section.name, hunks: this.hunks(section.hunks, lines) })) } : {},
        };
      });
  }

  public repoFindings(): ReviewRepoFinding[] {
    const checks = this.input.index?.checks;
    if (checks === undefined) {
      return [];
    }
    return [
      ...checks.newModuleDependencies.map((edge): ReviewRepoFinding => ({
        kind: 'module-dependency',
        severity: 'info',
        from: edge.from,
        to: edge.to,
        via: edge.via,
        ...edge.forwardRef === true ? { forwardRef: true } : {},
      })),
      ...checks.newCycles.map((modules): ReviewRepoFinding => ({ kind: 'module-cycle', severity: 'warn', modules })),
      ...checks.newFileCycles.map((files): ReviewRepoFinding => ({ kind: 'file-cycle', severity: 'warn', files })),
    ];
  }

  public counts(): ReviewCheckCounts | undefined {
    const checks = this.input.index?.checks;
    if (checks === undefined) {
      return undefined;
    }
    const broken = new Set(checks.danglingReferences.map(reference => reference.to)).size;
    const signatures = checks.signatureChanges.filter(change => change.callersOutsidePr.length > 0).length;
    const cycles = checks.newCycles.length + checks.newFileCycles.length;
    return {
      symbols: { ...checks.summary.symbols },
      brokenReferences: broken,
      signatureChanges: signatures,
      moduleDependencies: checks.newModuleDependencies.length + cycles,
      affectedRoutes: new Set(checks.affectedRoutes.map(route => route.routeId)).size,
      untested: checks.untested.length,
      needsLook: broken + signatures + cycles,
    };
  }

  private symbol(node: SymbolNode, lines: FileLines | undefined): ReviewSymbol {
    const change = node.change;
    const hunks = this.hunks(change?.hunks ?? [], lines);
    return {
      id: node.id,
      name: displayName(node),
      kind: node.kind,
      ...node.parent !== undefined ? { parent: node.parent } : {},
      module: node.module,
      status: change?.status ?? 'modified',
      range: this.rangeOf(node),
      ...node.route !== undefined ? { route: routeLabel(node.route, this.input.index?.globalPrefix) } : {},
      hunks,
      steps: this.input.order(hunks.flatMap(hunk => hunk.steps)),
      findings: this.findings.get(node.id) ?? [],
    };
  }

  private rangeOf(node: SymbolNode): [number, number] {
    return node.change?.status === 'removed' ? node.change.previousRange ?? node.range : node.range;
  }

  private hunks(hunks: readonly Hunk[], lines: FileLines | undefined): ReviewHunk[] {
    return hunks.map(hunk => {
      const steps = new Set<string>();
      for (const line of hunk.lines) {
        const step = line.t === '+' && line.n !== undefined ? lines?.added(line.n) : line.t === '-' && line.o !== undefined ? lines?.removed(line.o) : undefined;
        if (step !== undefined) {
          steps.add(step);
        }
      }
      return { ...hunk, lines: hunk.lines.map(line => ({ ...line })), steps: this.input.order(steps) };
    });
  }

  private collectFindings(index: Index): void {
    const checks = index.checks;
    if (checks === undefined) {
      return;
    }
    const callers = new Map<string, { refs: ReviewSymbolRef[]; renamed?: string }>();
    for (const reference of checks.danglingReferences) {
      const entry = callers.get(reference.to) ?? { refs: [] };
      entry.refs.push(this.ref(reference.from));
      if (reference.maybeRenamedTo !== undefined) {
        entry.renamed = reference.maybeRenamedTo;
      }
      callers.set(reference.to, entry);
    }
    for (const [id, entry] of callers) {
      this.add(id, { kind: 'broken-reference', severity: 'warn', callers: entry.refs, ...entry.renamed !== undefined ? { maybeRenamedTo: entry.renamed } : {} });
    }
    for (const change of checks.signatureChanges) {
      this.add(change.id, {
        kind: 'signature',
        severity: change.callersOutsidePr.length > 0 ? 'warn' : 'info',
        ...change.before !== undefined ? { before: change.before } : {},
        ...change.after !== undefined ? { after: change.after } : {},
        callersOutside: change.callersOutsidePr.map(id => this.ref(id)),
        callersInRun: change.callersInPr.map(id => this.ref(id)),
      });
    }
    for (const affected of checks.affectedRoutes) {
      this.add(affected.changed, { kind: 'route', severity: 'info', route: routeLabel(affected.route, index.globalPrefix), via: affected.chain.slice(1).map(id => this.ref(id)) });
    }
    for (const reach of checks.tests) {
      if (reach.testFiles.length > 0) {
        this.add(reach.id, { kind: 'tests', severity: 'ok', testFiles: reach.testFiles });
      }
    }
    for (const id of checks.untested) {
      this.add(id, { kind: 'untested', severity: 'warn' });
    }
  }

  private add(id: string, finding: ReviewFinding): void {
    const list = this.findings.get(id) ?? [];
    list.push(finding);
    this.findings.set(id, list);
  }

  private ref(id: string): ReviewSymbolRef {
    const node = this.nodes.get(id);
    const file = node?.file ?? id.split('#')[0] ?? id;
    return {
      id,
      name: node !== undefined ? displayName(node) : id.split('#')[1] ?? file,
      file,
      ...node !== undefined && node.change?.status !== 'removed' ? { line: node.range[0] } : {},
    };
  }
}

/** `OrdersService.priceFor` from `src/orders/orders.service.ts#OrdersService.priceFor`; a file node is its path. */
function displayName(node: SymbolNode): string {
  return node.id.includes('#') ? node.id.slice(node.id.indexOf('#') + 1) : node.name;
}
