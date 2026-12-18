import {describe, expect, it} from 'vitest';
import {WorkspaceCaptureState} from '../../../samples/sam3d_workspace/WorkspaceCaptureState.js';

describe('workspace capture state', () => {
  it('locks capture immediately and retains the last successful source on failure', () => {
    const state = new WorkspaceCaptureState();
    const first = state.begin()!;
    expect(state.begin()).toBeNull();
    expect(state.succeed(first, 'device-camera')).toBe(true);
    const replacement = state.begin()!;
    expect(state.fail(replacement, 'Camera unavailable')).toBe(true);
    expect(state.source).toBe('device-camera');
    expect(state.error).toBe('Camera unavailable');
    expect(state.begin()).not.toBeNull();
    expect(state.error).toBe('');
  });

  it('rejects stale captures after restoring a workspace or disposing', () => {
    const state = new WorkspaceCaptureState();
    const first = state.begin()!;
    state.invalidate('saved');
    const second = state.begin()!;
    expect(state.succeed(first, 'scene')).toBe(false);
    expect(state.fail(first, 'late error')).toBe(false);
    expect(state.source).toBe('saved');
    state.dispose();
    expect(state.succeed(second, 'scene')).toBe(false);
    expect(state.begin()).toBeNull();
  });
});
