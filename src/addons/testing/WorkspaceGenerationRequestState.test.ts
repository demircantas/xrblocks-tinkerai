import {describe, expect, it} from 'vitest';
import {WorkspaceGenerationRequestState} from '../../../samples/sam3d_workspace/WorkspaceGenerationRequestState.js';

describe('workspace generation request state', () => {
  it('requires an image and a nonblank prompt before submitting', () => {
    const state = new WorkspaceGenerationRequestState();
    expect(state.phase).toBe('preparing');
    expect(state.beginSubmission()).toBeNull();
    state.updateDraft({image: 'data:image/png;base64,abc', prompt: '  '});
    expect(state.canSubmit).toBe(false);
    state.updateDraft({prompt: 'a mug'});
    expect(state.phase).toBe('ready');
    state.updateDraft({image: ''});
    expect(state.phase).toBe('preparing');
  });

  it('locks immediately and keeps the submitted snapshot separate from edits', () => {
    const state = new WorkspaceGenerationRequestState({prompt: '  a mug  ', image: 'first'});
    const request = state.beginSubmission()!;
    expect(request.snapshot).toEqual({prompt: 'a mug', image: 'first'});
    expect(Object.isFrozen(request.snapshot)).toBe(true);
    expect(state.phase).toBe('submitting');
    state.updateDraft({image: 'second'});
    expect(state.draft.prompt).toBe('  a mug  ');
    state.updateDraft({prompt: 'a lamp'});
    expect(state.beginSubmission()).toBeNull();
    expect(state.markWaiting(request.id, 'job-1')).toBe(true);
    expect(state.beginSubmission()).toBeNull();
    expect(state.markLoading(request.id)).toBe(true);
    expect(state.beginSubmission()).toBeNull();
    expect(state.complete(request.id, 'asset-1')).toBe(true);
    expect(state.draft).toEqual({prompt: 'a lamp', image: 'second'});
    expect(state.request?.snapshot).toEqual({prompt: 'a mug', image: 'first'});
    expect(state.canSubmit).toBe(true);
  });

  it('preserves failed requests and retries their snapshot with a new identity', () => {
    const state = new WorkspaceGenerationRequestState({prompt: 'a mug', image: 'first'});
    const first = state.beginSubmission()!;
    state.markWaiting(first.id, 'job-1');
    state.fail(first.id, 'waiting', 'Generation failed');
    state.updateDraft({prompt: 'a lamp', image: 'second'});
    expect(state.retrySubmission()).toBeNull();
    state.updateDraft({prompt: 'a mug', image: 'first'});
    const retry = state.retrySubmission()!;
    expect(retry.id).not.toBe(first.id);
    expect(retry.snapshot).toEqual(first.snapshot);
    expect(state.draft).toEqual({prompt: 'a mug', image: 'first'});
    expect(state.fail(first.id, 'waiting', 'late')).toBe(false);
    expect(state.markWaiting(first.id, 'old-job')).toBe(false);
    state.markWaiting(retry.id, 'job-2');
    state.markLoading(retry.id);
    state.fail(retry.id, 'loading', 'Load failed');
    expect(state.retrySubmission()).toBeNull();
  });

  it('ignores obsolete callbacks after invalidation and disposal', () => {
    const state = new WorkspaceGenerationRequestState({prompt: 'a mug', image: 'first'});
    const first = state.beginSubmission()!;
    state.invalidate();
    const second = state.beginSubmission()!;
    expect(second.id).not.toBe(first.id);
    expect(state.markWaiting(first.id, 'old-job')).toBe(false);
    expect(state.fail(first.id, 'submitting', 'late')).toBe(false);
    expect(state.markWaiting(second.id, 'new-job')).toBe(true);
    state.dispose();
    expect(state.markLoading(second.id)).toBe(false);
    expect(state.beginSubmission()).toBeNull();
    expect(state.updateDraft({prompt: 'late'})).toBe(false);
    expect(state.draft).toEqual({prompt: '', image: ''});
    expect(state.isCurrent(undefined)).toBe(false);
  });

  it('stops foreground waiting without claiming to cancel the job', () => {
    const state = new WorkspaceGenerationRequestState({prompt: 'a mug', image: 'first'});
    const request = state.beginSubmission()!;
    expect(state.markWaiting(request.id, '')).toBe(false);
    state.markWaiting(request.id, 'job-1');
    expect(state.stopWaiting(request.id)).toBe(true);
    expect(state.request).toMatchObject({phase: 'stopped', jobId: 'job-1', waitingStopped: true});
    expect(state.canSubmit).toBe(true);
    expect(state.markLoading(request.id)).toBe(false);
    expect(state.resumeWaiting(request.id)).toBe(true);
    expect(state.canSubmit).toBe(false);
    expect(state.markLoading(request.id)).toBe(true);
    expect(state.complete(request.id, 'asset-1')).toBe(true);
    expect(state.stopWaiting(request.id)).toBe(false);
  });

  it('resumes polling and retries asset loading without submitting another job', () => {
    const state = new WorkspaceGenerationRequestState({prompt: 'a mug', image: 'first'});
    const request = state.beginSubmission()!;
    state.markWaiting(request.id, 'job-1');
    expect(state.markJobStatus(request.id, 'running')).toBe(true);
    expect(state.markJobStatus(request.id, 'running')).toBe(false);
    state.fail(request.id, 'polling', 'Offline');
    expect(state.retrySubmission()).toBeNull();
    expect(state.resumeWaiting(request.id)).toBe(true);
    const asset = {assetId: 'asset-1', glbUrl: 'asset.glb'};
    state.markLoading(request.id, asset);
    state.fail(request.id, 'loading', 'Load failed');
    expect(state.retryLoading(request.id)).toBe(true);
    expect(state.request).toMatchObject({phase: 'loading', jobId: 'job-1', resultAsset: asset});
    expect(state.complete(request.id, 'asset-1')).toBe(true);
    expect(state.retryLoading(request.id)).toBe(false);
  });

  it('rejects out-of-order transitions and invalid draft values', () => {
    const state = new WorkspaceGenerationRequestState({prompt: 'a mug', image: 'first'});
    expect(state.markLoading(undefined)).toBe(false);
    const request = state.beginSubmission()!;
    expect(state.complete(request.id, 'asset')).toBe(false);
    expect(state.markLoading(request.id)).toBe(false);
    expect(() => state.updateDraft({prompt: null})).toThrow(TypeError);
    expect(state.draft.prompt).toBe('a mug');
  });
});
