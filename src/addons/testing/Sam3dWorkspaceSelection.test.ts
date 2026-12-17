import {afterEach, describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';

vi.mock('xrblocks', () => ({}));

import {MeshSelectionController} from '../../../samples/sam3d_workspace/MeshSelectionController.js';
import {WorkspaceTwoHandScaleController} from '../../../samples/sam3d_workspace/WorkspaceTwoHandScaleController.js';

describe('SAM3D workspace asset selection restoration', () => {
  let controller: MeshSelectionController | undefined;

  afterEach(() => controller?.dispose());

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
});
