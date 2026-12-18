import {describe, expect, it, vi} from 'vitest';
import {WorkspaceSpeechInput} from '../../../samples/sam3d_workspace/WorkspaceSpeechInput.js';

function fixture() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  const recognizer = {
    recognition: {}, isListening: false,
    addEventListener(type: string, fn: (event: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event: any) => void) { listeners.get(type)?.delete(fn); },
    start: vi.fn(() => { recognizer.isListening = true; }),
    stop: vi.fn(),
  };
  const emit = (type: string, event = {}) => {
    if (type === 'end') recognizer.isListening = false;
    for (const fn of [...(listeners.get(type) || [])]) fn(event);
  };
  const callbacks = {onChange: vi.fn(), onCommit: vi.fn(), onStatus: vi.fn(), onNoSpeech: vi.fn()};
  return {recognizer, emit, callbacks, listeners, input: new WorkspaceSpeechInput(recognizer, callbacks)};
}

describe('workspace speech input', () => {
  it('keeps interim speech separate and commits final text only after end', () => {
    const {input, emit, callbacks, recognizer} = fixture();
    expect(input.start('a blue')).toBe(true);
    expect(input.phase).toBe('starting');
    emit('start');
    emit('result', {transcript: 'mug', isFinal: false});
    expect(input.interim).toBe('mug');
    expect(callbacks.onCommit).not.toHaveBeenCalled();
    expect(input.stop()).toBe(true);
    expect(recognizer.stop).toHaveBeenCalledOnce();
    emit('result', {transcript: 'mug', isFinal: true, originalEvent: {resultIndex: 0}});
    emit('end');
    expect(callbacks.onCommit).toHaveBeenCalledWith('a blue mug');
    expect(input.phase).toBe('idle');
  });

  it('preserves the draft on permission failure or no speech', () => {
    const {input, emit, callbacks} = fixture();
    input.start();
    emit('error', {error: 'not-allowed'});
    emit('end');
    expect(callbacks.onCommit).not.toHaveBeenCalled();
    expect(callbacks.onNoSpeech).not.toHaveBeenCalled();
    expect(callbacks.onStatus).toHaveBeenLastCalledWith(expect.stringContaining('permission was denied'));
    input.start();
    emit('end');
    expect(callbacks.onNoSpeech).toHaveBeenCalledOnce();
    expect(callbacks.onStatus).toHaveBeenLastCalledWith(expect.stringContaining('No speech'));
    input.start();
    emit('error', {error: 'no-speech'});
    emit('end');
    expect(callbacks.onNoSpeech).toHaveBeenCalledTimes(2);
  });

  it('ignores late results after cancellation and waits for end before restarting', () => {
    const {input, emit, callbacks, listeners} = fixture();
    input.start();
    input.cancel();
    expect(input.start()).toBe(false);
    emit('result', {transcript: 'late', isFinal: true});
    emit('end');
    expect(callbacks.onCommit).not.toHaveBeenCalled();
    expect(input.start()).toBe(true);
    input.dispose();
    expect([...listeners.values()].every(set => set.size === 0)).toBe(true);
    expect(input.start()).toBe(false);
  });

  it('reports unsupported recognition and synchronous start failure', () => {
    const status = vi.fn();
    const unavailable = new WorkspaceSpeechInput(null, {onStatus: status});
    expect(unavailable.start()).toBe(false);
    expect(status).toHaveBeenCalledWith(expect.stringContaining('Edit prompt'));
    const {input, recognizer, emit, callbacks} = fixture();
    recognizer.start.mockImplementation(() => emit('error', {error: 'not-allowed'}));
    input.start();
    expect(input.busy).toBe(false);
    expect(callbacks.onStatus).toHaveBeenCalledWith(expect.stringContaining('permission was denied'));
  });
});
