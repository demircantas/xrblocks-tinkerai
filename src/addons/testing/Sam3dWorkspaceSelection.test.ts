import {afterEach, describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {core} from 'xrblocks';

vi.mock('xrblocks', () => ({
  core: {renderer: {xr: {get isPresenting() { return false; }}}},
}));

import {MeshSelectionController} from '../../../samples/sam3d_workspace/MeshSelectionController.js';
import {WorkspaceSegmentationHistory} from '../../../samples/sam3d_workspace/WorkspaceSegmentationHistory.js';
import {WorkspaceTwoHandScaleController} from '../../../samples/sam3d_workspace/WorkspaceTwoHandScaleController.js';

describe('SAM3D workspace asset selection restoration', () => {
  let controller: MeshSelectionController | undefined;

  afterEach(() => {
    controller?.dispose();
    vi.restoreAllMocks();
  });

  it('records completed strokes per asset and restores masks through the change callback', () => {
    const root = new THREE.Group();
    const modelA = new THREE.Mesh(new THREE.BoxGeometry());
    const modelB = new THREE.Mesh(new THREE.BoxGeometry());
    root.add(modelA, modelB);
    const history = new WorkspaceSegmentationHistory();
    const records = new Map<string, Array<{nodePath: string; vertexIndices: number[]}>>();
    controller = new MeshSelectionController({
      sceneRoot: root,
      segmentationHistory: history,
      onSelectionChanged: ({assetId, selections}: {assetId: string; selections: Array<{nodePath: string; vertexIndices: number[]}>}) => {
        records.set(assetId, selections);
      },
    });
    const brush = controller;
    vi.spyOn(brush, 'sampleDrawFromSource').mockImplementation(() => {});
    const source = new THREE.Group();
    const event = {source: {controller: source}, reason: 'released'};
    const stroke = (mesh: THREE.Mesh, mode: 'keep' | 'discard') => {
      brush.setPaintMode(mode);
      brush.onSelectStart(event);
      brush.strokeWorldPoints = [mesh.localToWorld(new THREE.Vector3(0.5, 0.5, 0.5))];
      brush.onSelectEnd(event);
    };
    brush.attach({assetId: 'a', model: modelA});
    brush.setDrawMode(true);
    stroke(modelA, 'discard');
    const editedA = structuredClone(records.get('a'));
    expect(history.getStatus('a').undoCount).toBe(1);
    brush.attach({assetId: 'b', model: modelB});
    brush.setDrawMode(true);
    stroke(modelB, 'discard');
    const editedB = structuredClone(records.get('b'));
    brush.attach({assetId: 'a', model: modelA, selections: editedA});
    brush.setDrawMode(true);
    expect(brush.moveSegmentationHistory('undo')).toBe(true);
    expect(records.get('a')).toEqual([]);
    expect(records.get('b')).toEqual(editedB);
    expect(brush.moveSegmentationHistory('redo')).toBe(true);
    expect(records.get('a')).toEqual(editedA);
    expect(history.getStatus('b').undoCount).toBe(1);
  });

  it('ignores cancelled and unchanged strokes and makes reset undoable', () => {
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry());
    root.add(mesh);
    const history = new WorkspaceSegmentationHistory();
    const changed = vi.fn();
    controller = new MeshSelectionController({sceneRoot: root, segmentationHistory: history, onSelectionChanged: changed});
    const brush = controller;
    brush.attach({assetId: 'a', model: mesh});
    brush.setDrawMode(true);
    vi.spyOn(brush, 'sampleDrawFromSource').mockImplementation(() => {});
    const source = new THREE.Group();
    const event = {source: {controller: source}, reason: 'released'};
    const point = mesh.localToWorld(new THREE.Vector3(0.5, 0.5, 0.5));
    const stroke = (mode: 'keep' | 'discard', reason = 'released') => {
      brush.setPaintMode(mode);
      brush.onSelectStart(event);
      brush.strokeWorldPoints = [point];
      brush.onSelectEnd({...event, reason});
    };
    stroke('keep');
    stroke('discard', 'cancelled');
    expect(history.getStatus('a').canUndo).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    stroke('discard');
    const edited = brush.exportSelections();
    stroke('discard');
    expect(history.getStatus('a').undoCount).toBe(1);
    expect(brush.clearSelection()).toBe(true);
    expect(brush.exportSelections()).toEqual([]);
    expect(brush.clearSelection()).toBe(false);
    expect(brush.moveSegmentationHistory('undo')).toBe(true);
    expect(brush.exportSelections()).toEqual(edited);
    expect(brush.moveSegmentationHistory('redo')).toBe(true);
    expect(brush.exportSelections()).toEqual([]);
    expect(brush.moveSegmentationHistory('undo')).toBe(true);
    stroke('keep');
    expect(history.getStatus('a').canRedo).toBe(false);
    expect(brush.exportSelections()).toEqual([]);
    expect(brush.moveSegmentationHistory('undo')).toBe(true);
    expect(brush.exportSelections()).toEqual(edited);
    expect(brush.moveSegmentationHistory('redo')).toBe(true);
    expect(brush.exportSelections()).toEqual([]);
  });

  it('previews and stamps at the tracked fingertip, then discards a stroke if the tip is lost', () => {
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const root = new THREE.Group();
    root.scale.set(2, 1, 3);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry());
    root.add(mesh);
    const source = Object.assign(new THREE.Group(), {inputSource: {hand: {}}});
    const tip = new THREE.Vector3(0.2, 0.3, 0.4);
    let tracked = true;
    const changed = vi.fn();
    controller = new MeshSelectionController({
      sceneRoot: root,
      getHandBrushPoint: (_source: unknown, target: THREE.Vector3) => tracked ? target.copy(tip) : null,
      onSelectionChanged: changed,
    });
    controller.attach({assetId: 'test', model: mesh});
    controller.setDrawMode(true);
    controller.idlePreviewSource = source;
    controller.update();
    expect(controller.idlePreviewMeshes[0].getWorldPosition(new THREE.Vector3())).toEqual(tip);

    const event = {source: {controller: source}, reason: 'released'};
    controller.onSelectStart(event);
    expect(controller.strokeWorldPoints).toEqual([tip]);
    const sampleTime = vi.spyOn(performance, 'now').mockReturnValue(controller.lastStampTimeMs + 20);
    tip.x += 0.25;
    controller.onSelecting(event);
    expect(controller.strokeWorldPoints.length).toBeGreaterThan(2);
    expect(controller.sculptMesh.count).toBe(controller.strokeWorldPoints.length);
    for (const [index, point] of controller.strokeWorldPoints.entries()) {
      const matrix = new THREE.Matrix4();
      controller.sculptMesh.getMatrixAt(index, matrix);
      expect(new THREE.Vector3().setFromMatrixPosition(matrix).distanceTo(point)).toBeLessThan(1e-6);
    }
    tracked = false;
    controller.onSelecting(event);
    expect(controller.isPinching).toBe(false);
    expect(controller.sculptMesh).toBeNull();
    tracked = true;
    controller.onSelectEnd(event);
    expect(changed).not.toHaveBeenCalled();
    sampleTime.mockRestore();
  });

  it('applies the same world-space brush radius under nonuniform asset scale', () => {
    const root = new THREE.Group();
    const model = new THREE.Group();
    model.scale.set(4, 0.5, 2);
    model.rotation.z = 0.5;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0.03, 0, 0, // Outside at 12 cm.
      0, 0.12, 0, // Inside at 6 cm.
      0, 0, 0.02, // Inside at 4 cm.
    ], 3));
    model.add(new THREE.Mesh(geometry));
    root.add(model);
    controller = new MeshSelectionController({sceneRoot: root});
    controller.attach({assetId: 'scaled', model});
    controller.strokeWorldPoints = [new THREE.Vector3()];
    expect(controller.applyStrokeToSelection()).toBe(true);
    expect(controller.exportSelections()[0].vertexIndices).toEqual([0]);
  });

  it('matches exhaustive world-space tests for long Drop and Keep strokes', () => {
    const root = new THREE.Group();
    const model = new THREE.Mesh(new THREE.PlaneGeometry(1, 1, 100, 100));
    model.scale.set(1.4, 0.7, 2);
    model.rotation.z = 0.4;
    root.add(model);
    controller = new MeshSelectionController({sceneRoot: root});
    controller.attach({assetId: 'dense', model});
    const points = Array.from({length: 201}, (_, i) =>
      new THREE.Vector3(i / 200 - 0.5, Math.sin(i / 20) * 0.2, 0));
    controller.strokeWorldPoints = points;
    controller.selectionBrushRadius = 0.01;
    expect(controller.applyStrokeToSelection()).toBe(true);
    const position = model.geometry.attributes.position;
    const expected = [];
    for (let i = 0; i < position.count; i++) {
      const v = new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(model.matrixWorld);
      if (!points.some(p => v.distanceToSquared(p) <= 0.01 ** 2)) expected.push(i);
    }
    expect(controller.exportSelections()[0].vertexIndices).toEqual(expected);
    controller.setPaintMode('keep');
    controller.strokeWorldPoints = points;
    expect(controller.applyStrokeToSelection()).toBe(true);
    expect(controller.exportSelections()).toEqual([]);
  });

  it('keeps independent masks when switching away and restoring an asset', () => {
    const root = new THREE.Group();
    const records = new Map<string, Array<{nodePath: string; vertexIndices: number[]}>>();
    controller = new MeshSelectionController({
      sceneRoot: root,
      onSelectionChanged: ({assetId, selections}: {assetId: string; selections: Array<{nodePath: string; vertexIndices: number[]}>}) => {
        records.set(assetId, selections);
      },
    });
    const makeModel = () => {
      const model = new THREE.Group();
      const visualRoot = new THREE.Object3D();
      visualRoot.name = 'ModelViewerVisual';
      const mesh = new THREE.Mesh(new THREE.BoxGeometry());
      visualRoot.add(mesh);
      model.add(visualRoot);
      return {model, mesh};
    };
    const first = makeModel();
    const second = makeModel();

    controller.attach({assetId: 'asset-1', model: first.model});
    const firstPath = first.mesh.userData.selectionNodePath as string;
    controller.applySelections([{nodePath: firstPath, vertexIndices: [0, 1, 2]}]);
    const firstSaved = JSON.parse(JSON.stringify(records.get('asset-1')));
    expect(firstSaved?.[0].vertexIndices).toEqual([0, 1, 2]);

    controller.attach({assetId: 'asset-2', model: second.model});
    expect(records.get('asset-1')).toEqual(firstSaved);
    controller.applySelections([
      {nodePath: second.mesh.userData.selectionNodePath as string, vertexIndices: [4, 5]},
    ]);
    const secondSaved = JSON.parse(JSON.stringify(records.get('asset-2')));

    controller.attach({assetId: 'asset-1', model: first.model, selections: firstSaved});
    expect(controller.exportSelections()).toEqual(firstSaved);
    expect(records.get('asset-2')).toEqual(secondSaved);
    controller.attach({assetId: 'asset-2', model: second.model, selections: secondSaved});
    controller.applySelections([{nodePath: second.mesh.userData.selectionNodePath as string, vertexIndices: [1, 2, 3]}]);
    controller.attach({assetId: 'asset-1', model: first.model, selections: firstSaved});
    expect(controller.exportSelections()).toEqual(firstSaved);
  });

  it('releases replaced brush instance buffers while keeping shared geometry', () => {
    const model = new THREE.Group();
    model.add(new THREE.Mesh(new THREE.BoxGeometry()));
    controller = new MeshSelectionController({sceneRoot: new THREE.Group()});
    controller.attach({assetId: 'brush', model});
    controller.setDrawMode(true);
    const old = controller.sculptMesh;
    const release = vi.spyOn(old, 'dispose');
    const geometry = vi.spyOn(old.geometry, 'dispose');
    controller.ensureDebugSphereCapacity(100);
    expect(release).toHaveBeenCalledOnce();
    const next = vi.spyOn(controller.sculptMesh, 'dispose');
    controller.cancelStroke();
    expect(next).toHaveBeenCalledOnce();
    expect(geometry).not.toHaveBeenCalled();
  });

  it('keeps brush source geometry/counts stable across repeated kept-view rebuilds', () => {
    const root = new THREE.Group();
    const model = new THREE.Group();
    const visualRoot = new THREE.Object3D();
    visualRoot.name = 'ModelViewerVisual';
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 0.01, 0, 0, 0, 0.01, 0,
      0.02, 0, 0, 0.03, 0, 0, 0.02, 0.01, 0,
    ], 3));
    const source = new THREE.Mesh(geometry);
    visualRoot.add(source);
    model.add(visualRoot);
    controller = new MeshSelectionController({sceneRoot: root});

    for (let activation = 0; activation < 6; activation++) {
      const derivedGeometry = geometry.clone();
      const derived = new THREE.Mesh(derivedGeometry);
      derived.userData.isDerivedKeptOnly = true;
      model.add(derived);

      controller.attach({assetId: 'one-asset', model, selections: controller.exportSelections()});
      expect(controller.meshes).toEqual([source]);
      expect(controller.totalVertexCount).toBe(6);
      controller.setDrawMode(true);
      expect(controller.getDrawMode()).toBe(true);
      controller.ensureIdlePreviewResources();
      controller.selectionBrushRadius = 0.01;
      controller.setPaintMode(activation % 2 ? 'keep' : 'discard');
      expect(controller.idlePreviewMaterial.color.getHex()).toBe(
        activation % 2 ? 0x22c55e : 0xef4444
      );
      expect(controller.sculptSphereMaterial.color.getHex()).toBe(
        activation % 2 ? 0x22c55e : 0xef4444
      );
      controller.strokeWorldPoints = [new THREE.Vector3(0, 0, 0)];
      controller.applyStrokeToSelection();
      expect(controller.getSelectionCount()).toBeGreaterThan(0);
      expect(controller.getSelectionCount()).toBeLessThanOrEqual(6);

      model.remove(derived);
      derivedGeometry.dispose();
    }
  });

  it('saves a completed stroke without adding a retained-point overlay', () => {
    const scene = new THREE.Group();
    const model = new THREE.Group();
    const visualRoot = new THREE.Object3D();
    visualRoot.name = 'ModelViewerVisual';
    const sourceGeometry = new THREE.BoxGeometry();
    const source = new THREE.Mesh(sourceGeometry);
    visualRoot.add(source);
    model.add(visualRoot);
    scene.add(model);
    const onSelectionChanged = vi.fn();
    controller = new MeshSelectionController({sceneRoot: scene, onSelectionChanged});
    controller.attach({assetId: 'preview', model});
    controller.setDrawMode(true);
    controller.setPaintMode('discard');
    vi.spyOn(controller, 'sampleDrawFromSource').mockImplementation(() => {});
    const event = {source: {controller: new THREE.Group()}, reason: 'released'};
    const vertex = new THREE.Vector3().fromBufferAttribute(sourceGeometry.getAttribute('position'), 0);
    controller.onSelectStart(event);
    controller.strokeWorldPoints = [source.localToWorld(vertex)];
    controller.onSelectEnd(event);

    expect(controller.getSelectionCount()).toBeLessThan(sourceGeometry.getAttribute('position').count);
    expect(onSelectionChanged).toHaveBeenCalledWith(expect.objectContaining({
      assetId: 'preview',
      selections: controller.exportSelections(),
    }));
    expect(model.children).toEqual([visualRoot]);
  });

  it('preserves the mask and updates brush bounds after a combined transform', () => {
    const scene = new THREE.Group();
    const root = new THREE.Group();
    const model = new THREE.Group();
    const visual = new THREE.Group();
    visual.name = 'ModelViewerVisual';
    const mesh = new THREE.Mesh(new THREE.BoxGeometry());
    visual.add(mesh);
    model.add(visual);
    root.add(model);
    scene.add(root);
    controller = new MeshSelectionController({sceneRoot: scene});
    controller.attach({assetId: 'mug', model});
    controller.applySelections([{nodePath: mesh.userData.selectionNodePath, vertexIndices: [0, 2]}]);
    const mask = structuredClone(controller.exportSelections());

    const a = new THREE.Group();
    const b = new THREE.Group();
    b.position.x = 0.2;
    const transform = new WorkspaceTwoHandScaleController();
    expect(transform.start('mug', root, model, a, b)).toBe(true);
    b.position.set(0, 0.4, 0);
    expect(transform.update()).toBe(true);
    expect(transform.end(b)).toBe(true);

    expect(controller.exportSelections()).toEqual(mask);
    controller.setDrawMode(true);
    expect(controller.sculptBounds.getSize(new THREE.Vector3()).x).toBeCloseTo(2);
  });

  it('keeps a stroke with its original source and discards it on tracking loss', () => {
    const root = new THREE.Group();
    const model = new THREE.Group();
    model.add(new THREE.Mesh(new THREE.BoxGeometry()));
    root.add(model);
    controller = new MeshSelectionController({sceneRoot: root});
    controller.attach({assetId: 'mug', model});
    controller.setDrawMode(true);
    const sample = vi.spyOn(controller, 'sampleDrawFromSource').mockImplementation(() => {});
    const apply = vi.spyOn(controller, 'applyStrokeToSelection').mockReturnValue(false);
    const first = new THREE.Group();
    const second = new THREE.Group();
    const firstEvent = {source: {controller: first}, reason: 'released'};
    const secondEvent = {source: {controller: second}, reason: 'released'};

    controller.onSelectStart(firstEvent);
    controller.onSelectStart(secondEvent);
    controller.onSelecting(secondEvent);
    controller.onSelectEnd(secondEvent);
    expect(sample.mock.calls).toEqual([[first, true]]);
    expect(apply).not.toHaveBeenCalled();
    controller.onSelectEnd(firstEvent);
    expect(apply).toHaveBeenCalledTimes(1);

    controller.onSelectStart(firstEvent);
    first.visible = false;
    controller.update();
    first.visible = true;
    controller.onSelecting(firstEvent);
    controller.onSelectEnd(firstEvent);
    expect(sample.mock.calls).toEqual([[first, true], [first, true]]);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it.each(['update', 'release', 'cancelled release'])('discards a stroke on %s after input replacement', (when) => {
    const root = new THREE.Group();
    const model = new THREE.Group();
    model.add(new THREE.Mesh(new THREE.BoxGeometry()));
    root.add(model);
    const changed = vi.fn();
    controller = new MeshSelectionController({sceneRoot: root, onSelectionChanged: changed});
    controller.attach({assetId: 'mug', model});
    controller.setDrawMode(true);
    vi.spyOn(controller, 'sampleDrawFromSource').mockImplementation(() => {});
    const apply = vi.spyOn(controller, 'applyStrokeToSelection');
    const source = Object.assign(new THREE.Group(), {inputSource: {id: 1}});
    const event = {source: {controller: source}, reason: 'released'};
    controller.onSelectStart(event);
    source.inputSource = {id: 2};
    if (when === 'update') controller.update();
    controller.onSelectEnd({...event, reason: when === 'cancelled release' ? 'source-lost' : 'released'});
    expect(controller.isPinching).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });
});
