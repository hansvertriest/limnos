/**
 * @mechanic step-path-codec
 * @responsibility Own the address format of run nodes: parse and format step-paths, slice keys (`02-auth-api`) and the user form `step[:slice]`.
 * @hides A small exported value module. Hides zero-padding, index-or-id slice lookup and the mapping between user form, storage form and slice key.
 * @interface parse(user string) → step-path or error; format(step-path, form) → string; sliceKey(slice, position) → string; resolve(step-path, slice list) → concrete node.
 * @dependsOn step-path, slice, validation-error
 * @rejected Splitting strings on `:` and `/` where needed (CLI, store, events, rerun): four copies of a format that is part of the storage contract.
 */
import type { Slice } from '../schema/pipeline-schema.js';
import type { Checked, ValidationError } from '../validation/validation-error.js';
import type { NodePath, SlicePosition, StepPath } from './step-path.js';

const ID = '[a-z][a-z0-9]*(?:-[a-z0-9]+)*';
const USER_FORM = new RegExp(`^(${ID})(?::(?:(\\d+)|(${ID})))?(?:/(${ID}))?$`);
const STORAGE_FORM = new RegExp(`^(${ID})(?:/(\\d+)-(${ID})(?:/(${ID}))?)?$`);
const MIN_KEY_DIGITS = 2;

export class StepPathCodec {
  /** Parses the user form: `build`, `build:03`, `build:auth-api`, optionally `/<sub-step>`. */
  public parse(text: string): Checked<StepPath> {
    const match = USER_FORM.exec(text.trim());
    if (match === null) {
      return invalid(text, 'write `<step>` or `<step>:<slice>`, where the slice is an index (`03`) or an id (`auth-api`)');
    }
    const [, step = '', index, id, subStep] = match;
    if (index !== undefined && Number(index) < 1) {
      return invalid(text, 'slice indexes start at 1');
    }
    const slice = index !== undefined ? { index: Number(index) } : id !== undefined ? { id } : undefined;
    if (subStep !== undefined && slice === undefined) {
      return invalid(text, 'a sub-step needs a slice: `<step>:<slice>/<sub-step>`');
    }
    return { ok: true, value: { step, ...slice ? { slice } : {}, ...subStep !== undefined ? { subStep } : {} } };
  }

  /**
   * Parses the storage form, e.g. `build/02-auth-api/implement`. The list length is unknown there,
   * so `total` is the shortest length with the key's padding width (0 for two digits, 100 for
   * three): formatting the result gives back the same key (`100-x`, `007-y`).
   */
  public parseStorage(text: string): Checked<NodePath> {
    const match = STORAGE_FORM.exec(text);
    if (match === null) {
      return invalid(text, 'expected `<step>[/<nn>-<slice-id>[/<sub-step>]]`');
    }
    const [, step = '', index, id, subStep] = match;
    const slice = index !== undefined && id !== undefined ? { index: Number(index), total: totalForWidth(index.length), id } : undefined;
    return { ok: true, value: { step, ...slice ? { slice } : {}, ...subStep !== undefined ? { subStep } : {} } };
  }

  /** The storage form of a node (`build/02-auth-api/implement`) or its user form (`build:02/implement`). */
  public format(path: NodePath, form: 'storage' | 'user'): string;
  public format(path: StepPath, form: 'user'): string;
  public format(path: StepPath | NodePath, form: 'storage' | 'user'): string {
    const parts = [path.step];
    const slice = path.slice;
    if (form === 'storage') {
      if (slice !== undefined) {
        parts.push(this.sliceKey(slice as SlicePosition));
      }
      if (path.subStep !== undefined) {
        parts.push(path.subStep);
      }
      return parts.join('/');
    }
    let text = path.step;
    if (slice !== undefined) {
      text += ':' + ('index' in slice ? this.pad(slice.index, 'total' in slice ? slice.total : 0) : slice.id);
    }
    return path.subStep !== undefined ? `${text}/${path.subStep}` : text;
  }

  /** `02-auth-api`: the zero-padded index (at least two digits, more for long lists) and the slice id. */
  public sliceKey(position: SlicePosition): string {
    return `${this.pad(position.index, position.total)}-${position.id}`;
  }

  /** The position of each slice in a list. */
  public positions(slices: readonly Pick<Slice, 'id'>[]): SlicePosition[] {
    return slices.map((slice, i) => ({ index: i + 1, total: slices.length, id: slice.id }));
  }

  /** Resolves a user step-path against a slice list into a concrete node. */
  public resolve(path: StepPath, slices: readonly Pick<Slice, 'id'>[]): Checked<NodePath> {
    if (path.slice === undefined) {
      return { ok: true, value: { step: path.step, ...path.subStep !== undefined ? { subStep: path.subStep } : {} } };
    }
    const positions = this.positions(slices);
    const selector = path.slice;
    const position = 'index' in selector ? positions[selector.index - 1] : positions.find(p => p.id === selector.id);
    if (position === undefined) {
      const name = 'index' in selector ? `index ${selector.index}` : `\`${selector.id}\``;
      return { ok: false, errors: [{ code: 'unknown-slice', path: '', message: `no slice ${name} in a list of ${slices.length}` }] };
    }
    return { ok: true, value: { step: path.step, slice: position, ...path.subStep !== undefined ? { subStep: path.subStep } : {} } };
  }

  private pad(index: number, total: number): string {
    return String(index).padStart(Math.max(MIN_KEY_DIGITS, String(total).length), '0');
  }
}

/** The shortest list length whose keys are padded to `width` digits. */
function totalForWidth(width: number): number {
  return width > MIN_KEY_DIGITS ? 10 ** (width - 1) : 0;
}

function invalid<T>(text: string, hint: string): Checked<T> {
  const error: ValidationError = { code: 'invalid-step-path', path: '', message: `\`${text}\` is not a step-path: ${hint}` };
  return { ok: false, errors: [error] };
}

/** The one codec instance clients and the engine share. */
export const stepPathCodec: StepPathCodec = new StepPathCodec();
