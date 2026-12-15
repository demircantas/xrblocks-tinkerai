import {afterEach, describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';

vi.mock('xrblocks', () => ({}));

import {MeshSelectionController} from '../../../samples/sam3d_workspace/MeshSelectionController.js';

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
    expect(first.mesh.children.some((child) => child.userData.isSelectionPreview)).toBe(false);
    expect(records.get('asset-2')).toEqual(secondSaved);
    controller.attach({assetId: 'asset-2', model: second.model, selections: secondSaved});
    controller.applySelections([{nodePath: second.mesh.userData.selectionNodePath as string, vertexIndices: [1, 2, 3]}]);
    expect(second.mesh.children.some((child) => child.userData.isSelectionPreview)).toBe(false);
    controller.attach({assetId: 'asset-1', model: first.model, selections: firstSaved});
    expect(controller.exportSelections()).toEqual(firstSaved);
    expect(first.mesh.children.some((child) => child.userData.isSelectionPreview)).toBe(false);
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

  it('renders retained-vertex preview independently when source meshes are hidden', () => {
    const scene = new THREE.Group();
    const model = new THREE.Group();
    const visualRoot = new THREE.Object3D();
    visualRoot.name = 'ModelViewerVisual';
    const sourceGeometry = new THREE.BoxGeometry();
    const source = new THREE.Mesh(sourceGeometry);
    visualRoot.add(source);
    model.add(visualRoot);
    scene.add(model);
    controller = new MeshSelectionController({sceneRoot: scene});
    controller.attach({assetId: 'preview', model});
    source.visible = false;

    const count = controller.renderSelectionPreview();
    const previews = model.children.filter((child) => child.userData.isSelectionPreview);
    expect(count).toBe(sourceGeometry.getAttribute('position').count);
    expect(previews).toHaveLength(1);
    expect(previews[0].parent).toBe(model);
    expect(previews[0].geometry).not.toBe(sourceGeometry);
    expect(previews[0].visible).toBe(true);

    controller.clearSelectionPreview();
    expect(model.children.some((child) => child.userData.isSelectionPreview)).toBe(false);
  });
});
