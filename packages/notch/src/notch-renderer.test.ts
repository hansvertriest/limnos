import { describe, expect, it } from 'vitest';
import { NotchFrameBuilder } from './notch-frame';
import { NotchRenderer } from './notch-renderer';
import type { NotchCanvas, NotchContext } from './notch-renderer';
import { PALETTE } from './notch-palette';

interface Call {
  readonly op: string;
  readonly args: readonly unknown[];
  readonly fill: unknown;
}

function fakeCanvas(): { canvas: NotchCanvas; calls: Call[] } {
  const calls: Call[] = [];
  const context = {
    fillStyle: '' as unknown,
    font: '',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    setTransform: (...args: unknown[]) => calls.push({ op: 'setTransform', args, fill: null }),
    clearRect: (...args: unknown[]) => calls.push({ op: 'clearRect', args, fill: null }),
    fillRect: (...args: unknown[]) => calls.push({ op: 'fillRect', args, fill: context.fillStyle }),
    fillText: (...args: unknown[]) => calls.push({ op: 'fillText', args, fill: context.fillStyle }),
  };
  const canvas: NotchCanvas = { width: 0, height: 0, style: { width: '', height: '' }, getContext: () => context as unknown as NotchContext };
  return { canvas, calls };
}

describe('notch-renderer', () => {
  it('sizes the backing store by the scale, clears it transparent and paints with smoothing off', () => {
    const { canvas, calls } = fakeCanvas();
    const builder = new NotchFrameBuilder({ width: 440, height: 176 });
    builder.rect(10, 0, 20, 6, 'lava');
    new NotchRenderer(canvas, 2).draw(builder.build());
    expect([canvas.width, canvas.height, canvas.style.width, canvas.style.height]).toEqual([880, 352, '440px', '176px']);
    expect(calls[0]).toMatchObject({ op: 'setTransform', args: [2, 0, 0, 2, 0, 0] });
    expect(calls[1]).toMatchObject({ op: 'clearRect', args: [0, 0, 440, 176] });
    expect(calls[2]).toEqual({ op: 'fillRect', args: [10, 0, 20, 6], fill: PALETTE.lava });
  });

  it('draws pixel runs one pixel each, block text from the font and mono text at the fixed advance', () => {
    const { canvas, calls } = fakeCanvas();
    const builder = new NotchFrameBuilder({ width: 100, height: 40 });
    builder.px(1, 1, 'ash');
    builder.px(2, 1, 'ash');
    builder.text('I', 10, 10, 'ink', 'block', 1);
    builder.text('ab', 30, 10, 'ink', 'mono', 10);
    new NotchRenderer(canvas).draw(builder.build());
    const fills = calls.filter(c => c.op === 'fillRect');
    // 2 pixels, then the 9 lit cells of the block I.
    expect(fills).toHaveLength(2 + 9);
    expect(calls.filter(c => c.op === 'fillText').map(c => c.args)).toEqual([['a', 30, 10], ['b', 36, 10]]);
  });

  it('tints a heated primitive towards lava', () => {
    const { canvas, calls } = fakeCanvas();
    const builder = new NotchFrameBuilder({ width: 10, height: 10 });
    builder.heat = 0.5;
    builder.rect(0, 0, 1, 1, 'rock');
    new NotchRenderer(canvas).draw(builder.build());
    expect(calls.at(-1)?.fill).toMatch(/^rgb\(/);
    expect(calls.at(-1)?.fill).not.toBe(PALETTE.rock);
  });
});
