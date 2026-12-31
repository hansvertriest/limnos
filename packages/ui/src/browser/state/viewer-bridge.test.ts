import { describe, expect, it } from 'vitest';
import type { ReviewBase } from '../../contract/ui-api-contract';
import { ViewerBridge } from './viewer-bridge';
import type { MessageHost } from './viewer-bridge';

const host: MessageHost = { addEventListener: () => undefined, removeEventListener: () => undefined };

describe('viewer-bridge', () => {
  it('follows the PR page\'s topic under the base its viewer path was made for, and drops it on detach', () => {
    const follows: string[] = [];
    const api = {
      streamViewer: (runId: string, pr: string, base: ReviewBase | undefined) => {
        const key = `${runId}:${pr}:${base ?? '-'}`;
        follows.push(key);
        return () => follows.push(`stop ${key}`);
      },
    };
    const bridge = new ViewerBridge(api, host);
    const detach = bridge.attach('r', 'backend', 'parent', () => null);
    detach();
    bridge.attach('r', 'backend', 'run', () => null);
    expect(follows).toEqual(['r:backend:parent', 'stop r:backend:parent', 'r:backend:run']);
  });
});
