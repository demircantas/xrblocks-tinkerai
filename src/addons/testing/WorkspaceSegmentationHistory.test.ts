import {describe, expect, it} from 'vitest';
import {
  SegmentationDeltaBuilder,
  WorkspaceSegmentationHistory,
} from '../../../samples/sam3d_workspace/WorkspaceSegmentationHistory.js';

function delta(keep: boolean, nodes: Array<[string, number, number[]]>) {
  const builder = new SegmentationDeltaBuilder(keep);
  for (const [path, count, indices] of nodes) {
    builder.beginNode(path, count);
    for (const index of indices) builder.addVertex(index);
  }
  return builder.finish();
}

function applyTo(masks: Map<string, Uint8Array>) {
  return (change: ReturnType<typeof delta>, direction: 'undo' | 'redo') =>
    change.apply(direction, (path: string) => masks.get(path));
}

describe('workspace segmentation history', () => {
  it('stores sparse changes and dense bitsets and restores exact masks', () => {
    const masks = new Map([
      ['a', new Uint8Array(100).fill(1)],
      ['b', new Uint8Array(100).fill(1)],
    ]);
    const change = delta(false, [
      ['a', 100, [2, 99]],
      ['b', 100, [0, 31, 32, 63, 64, 95, 99]],
    ]);
    expect(change.encodings).toEqual([
      {path: 'a', encoding: 'indices'}, {path: 'b', encoding: 'bits'},
    ]);
    expect(change.byteLength).toBe(24);
    const apply = applyTo(masks);
    const history = new WorkspaceSegmentationHistory();
    expect(apply(change, 'redo')).toEqual([
      {path: 'a', countChange: -2}, {path: 'b', countChange: -7},
    ]);
    const after = [...masks.values()].map(mask => mask.slice());
    history.record('asset', change);
    expect(history.undo('asset', apply)).toBe(true);
    expect([...masks.values()].every(mask => mask.every(Boolean))).toBe(true);
    expect(history.redo('asset', apply)).toBe(true);
    expect([...masks.values()]).toEqual(after);
  });

  it('keeps independent stacks and invalidates redo only for an effective edit', () => {
    const history = new WorkspaceSegmentationHistory();
    const masksA = new Map([['mesh', new Uint8Array(8).fill(1)]]);
    const masksB = new Map([['mesh', new Uint8Array(8).fill(1)]]);
    const a = applyTo(masksA);
    const b = applyTo(masksB);
    const first = delta(false, [['mesh', 8, [0]]]);
    const second = delta(false, [['mesh', 8, [1]]]);
    a(first, 'redo');
    history.record('a', first);
    b(second, 'redo');
    history.record('b', second);
    history.undo('a', a);
    expect(history.record('a', delta(false, [['mesh', 8, []]]))).toBe(false);
    expect(history.getStatus('a').canRedo).toBe(true);
    const replacement = delta(false, [['mesh', 8, [2]]]);
    a(replacement, 'redo');
    history.record('a', replacement);
    expect(history.getStatus('a').canRedo).toBe(false);
    expect(history.getStatus('b').undoCount).toBe(1);
    expect([...masksA.get('mesh')!]).toEqual([1, 1, 0, 1, 1, 1, 1, 1]);
    expect([...masksB.get('mesh')!]).toEqual([1, 0, 1, 1, 1, 1, 1, 1]);
    history.undo('b', b);
    expect(history.getStatus('a').undoCount).toBe(1);
  });

  it('supports keep-none, keep-all and an undoable reset', () => {
    const masks = new Map([['mesh', new Uint8Array(64).fill(1)]]);
    const apply = applyTo(masks);
    const history = new WorkspaceSegmentationHistory();
    const all = Array.from({length: 64}, (_, i) => i);
    const drop = delta(false, [['mesh', 64, all]]);
    apply(drop, 'redo');
    history.record('a', drop);
    expect(masks.get('mesh')!.every(value => value === 0)).toBe(true);
    const reset = delta(true, [['mesh', 64, all]]);
    apply(reset, 'redo');
    history.record('a', reset);
    history.undo('a', apply);
    expect(masks.get('mesh')!.every(value => value === 0)).toBe(true);
    history.undo('a', apply);
    expect(masks.get('mesh')!.every(Boolean)).toBe(true);
    history.redo('a', apply);
    history.redo('a', apply);
    expect(masks.get('mesh')!.every(Boolean)).toBe(true);
  });

  it('evicts oldest operations while preserving a usable undo and redo chain', () => {
    const masks = new Map([['mesh', new Uint8Array(10).fill(1)]]);
    const apply = applyTo(masks);
    const history = new WorkspaceSegmentationHistory({maxOperations: 2});
    for (let i = 0; i < 3; i++) {
      const change = delta(false, [['mesh', 10, [i]]]);
      apply(change, 'redo');
      history.record('a', change);
    }
    expect(history.getStatus('a').undoCount).toBe(2);
    expect(history.undo('a', apply)).toBe(true);
    expect(history.undo('a', apply)).toBe(true);
    expect(history.undo('a', apply)).toBe(false);
    expect(Array.from(masks.get('mesh')!.subarray(0, 3))).toEqual([0, 1, 1]);
    history.redo('a', apply);
    history.redo('a', apply);
    expect(Array.from(masks.get('mesh')!.subarray(0, 3))).toEqual([0, 0, 0]);
  });

  it('evicts across assets and releases accounting on removal and clear', () => {
    const change = delta(false, [['m', 10, [0]]]);
    const history = new WorkspaceSegmentationHistory({workspaceBytes: change.estimatedBytes * 2});
    history.record('a', change);
    history.record('b', change);
    history.undo('b', () => {});
    history.record('c', change);
    expect(history.getStatus('a').canUndo).toBe(false);
    expect(history.getStatus('b').canRedo).toBe(true);
    expect(history.estimatedBytes).toBe(change.estimatedBytes * 2);
    history.removeAsset('b');
    expect(history.estimatedBytes).toBe(change.estimatedBytes);
    history.clear();
    expect(history.estimatedBytes).toBe(0);
    expect(history.getStatus('c').canUndo).toBe(false);
  });

  it('drops the farthest redo before nearer redo under memory pressure', () => {
    const changes = [0, 1, 2].map(index => delta(false, [['m', 10, [index]]]));
    const history = new WorkspaceSegmentationHistory({workspaceBytes: changes[0].estimatedBytes * 3});
    for (const change of changes) history.record('a', change);
    history.undo('a', () => {});
    history.undo('a', () => {});
    history.undo('a', () => {});
    history.record('b', changes[0]);
    expect(history.getStatus('a').redoCount).toBe(2);
    const applied: unknown[] = [];
    history.redo('a', entry => { applied.push(entry); });
    history.redo('a', entry => { applied.push(entry); });
    expect(applied[0]).toBe(changes[0]);
    expect(applied[1]).toBe(changes[1]);
    expect(history.redo('a', () => {})).toBe(false);
  });

  it('enforces the per-asset byte budget independently of the workspace budget', () => {
    const changes = [0, 1, 2].map(index => delta(false, [['m', 10, [index]]]));
    const history = new WorkspaceSegmentationHistory({
      assetBytes: changes[0].estimatedBytes * 2,
      workspaceBytes: changes[0].estimatedBytes * 10,
    });
    for (const change of changes) history.record('a', change);
    history.record('b', changes[0]);
    expect(history.getStatus('a').undoCount).toBe(2);
    expect(history.getStatus('b').undoCount).toBe(1);
    const applied: unknown[] = [];
    history.undo('a', entry => { applied.push(entry); });
    history.undo('a', entry => { applied.push(entry); });
    expect(applied[0]).toBe(changes[2]);
    expect(applied[1]).toBe(changes[1]);
    expect(history.undo('a', () => {})).toBe(false);
  });

  it('retains a single oversized latest edit and evicts older entries', () => {
    const small = delta(false, [['m', 100, [0]]]);
    const large = delta(false, [['m', 100, Array.from({length: 100}, (_, i) => i)]]);
    const history = new WorkspaceSegmentationHistory({assetBytes: 140, workspaceBytes: 145});
    history.record('a', small);
    history.record('b', large);
    expect(history.getStatus('a').canUndo).toBe(false);
    expect(history.getStatus('b').undoCount).toBe(1);
    expect(history.estimatedBytes).toBe(large.estimatedBytes);
  });

  it('validates all masks before changing any and keeps stacks unchanged on failure', () => {
    const change = delta(false, [['a', 4, [0]], ['b', 4, [1]]]);
    const masks = new Map([['a', new Uint8Array(4)], ['b', new Uint8Array(4).fill(1)]]);
    const history = new WorkspaceSegmentationHistory();
    history.record('asset', change);
    expect(() => history.undo('asset', applyTo(masks))).toThrow('does not match b');
    expect([...masks.get('a')!]).toEqual([0, 0, 0, 0]);
    expect(history.getStatus('asset')).toMatchObject({undoCount: 1, redoCount: 0});
    expect(() => change.apply('undo', () => new Uint8Array(2))).toThrow('Invalid segmentation mask');
    expect(history.undo('asset', () => false)).toBe(false);
    expect(() => history.undo('asset', () => history.clear())).toThrow('being applied');
    expect(history.getStatus('asset').canUndo).toBe(true);
  });

  it('rejects invalid or repeated vertices and paths', () => {
    expect(() => new SegmentationDeltaBuilder('keep' as unknown as boolean)).toThrow();
    const builder = new SegmentationDeltaBuilder(true).beginNode('a', 4);
    builder.addVertex(1);
    expect(() => builder.addVertex(1)).toThrow();
    expect(() => builder.addVertex(4)).toThrow();
    expect(() => builder.beginNode('a', 4)).toThrow();
    builder.finish();
    expect(() => builder.addVertex(2)).toThrow();
    expect(() => builder.finish()).toThrow();
    expect(() => new WorkspaceSegmentationHistory({maxOperations: 0})).toThrow();
  });

  it('matches snapshot history over mixed deterministic edits and navigation', () => {
    const history = new WorkspaceSegmentationHistory({maxOperations: 300});
    const masks = new Map([['mesh', new Uint8Array(96).fill(1)]]);
    const apply = applyTo(masks);
    const undo: Uint8Array[] = [];
    const redo: Uint8Array[] = [];
    let seed = 37;
    const random = () => { seed = (seed * 16807) % 2147483647; return seed; };
    for (let step = 0; step < 250; step++) {
      const current = masks.get('mesh')!;
      const action = random() % 5;
      if (action === 0 && undo.length) {
        redo.push(current.slice());
        const expected = undo.pop()!;
        expect(history.undo('a', apply)).toBe(true);
        expect(current).toEqual(expected);
      } else if (action === 1 && redo.length) {
        undo.push(current.slice());
        const expected = redo.pop()!;
        expect(history.redo('a', apply)).toBe(true);
        expect(current).toEqual(expected);
      } else {
        const keep = !!(random() % 2);
        const indices: number[] = [];
        for (let i = 0; i < current.length; i++) {
          if (random() % 4 === 0 && Boolean(current[i]) !== keep) indices.push(i);
        }
        const change = delta(keep, [['mesh', current.length, indices]]);
        if (indices.length) {
          undo.push(current.slice());
          redo.length = 0;
          apply(change, 'redo');
        }
        expect(history.record('a', change)).toBe(indices.length > 0);
      }
      expect(history.getStatus('a')).toMatchObject({undoCount: undo.length, redoCount: redo.length});
    }
  });
});
