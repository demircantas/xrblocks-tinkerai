import {afterEach, describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';

import {WorkspaceAssetInteractionController} from '../../../samples/sam3d_workspace/WorkspaceAssetInteractionController.js';
import {
  applyAuthoredAssetTransform,
  readAuthoredAssetTransform,
} from '../../../samples/sam3d_workspace/AssetTransformState.js';

function makeAsset(z: number) {
  const root = new THREE.Group();
  const content = new THREE.Group();
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.4, 0.4),
    new THREE.MeshBasicMaterial()
  );
  mesh.position.z = z;
  content.add(mesh);
  root.add(content);
  return {root, content, mesh};
}

function makeController(z = 0) {
  const controller = new THREE.Group();
  controller.position.z = z;
  controller.updateMatrixWorld(true);
  return controller;
}

describe('SAM3D workspace object interaction foundation', () => {
  let picker: WorkspaceAssetInteractionController | undefined;
  let scene: THREE.Group | undefined;

  afterEach(() => {
    picker?.dispose();
    scene?.clear();
    picker = undefined;
    scene = undefined;
  });

  it('picks the nearest visible asset without enabling its XR pointer hits', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const far = makeAsset(-3);
    const near = makeAsset(-2);
    far.root.xb = {pointerEvents: 'none'};
    near.root.xb = {pointerEvents: 'none'};
    picker.registerAsset('far', far.root, far.content);
    picker.registerAsset('near', near.root, near.content);

    expect(picker.pick(new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1))))
      .toBe('near');
    expect(far.root.xb?.pointerEvents).toBe('none');
    expect(near.root.xb?.pointerEvents).toBe('none');
  });

  it('selects the hovered asset on pinch release even if the aim ray shifts', () => {
    scene = new THREE.Group();
    const onSelect = vi.fn();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, onSelect});
    const asset = makeAsset(-2);
    picker.registerAsset('mug', asset.root, asset.content);
    const controller = makeController();

    expect(picker.beginSelection(controller)).toBe('mug');
    expect(picker.endSelection(controller, {released: true})).toBe('mug');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('mug');

    picker.updateHover(controller);
    picker.beginSelection(controller);
    controller.position.x = 4;
    controller.updateMatrixWorld(true);
    expect(picker.endSelection(controller, {released: true})).toBe('mug');
    expect(onSelect).toHaveBeenCalledTimes(2);

    picker.beginSelection(controller);
    expect(picker.endSelection(controller, {released: false})).toBeNull();
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('keeps UI-blocked selections out of object picking and clears lost sources', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const asset = makeAsset(-2);
    picker.registerAsset('mug', asset.root, asset.content);
    const controller = makeController();

    expect(picker.beginSelection(controller, {blocked: true})).toBeNull();
    expect(picker.endSelection(controller, {released: true})).toBeNull();
    picker.beginSelection(controller);
    picker.removeController(controller);
    expect(picker.endSelection(controller, {released: true})).toBeNull();
  });

  it('distinguishes hovered, selected, and painting visuals', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const asset = makeAsset(-2);
    picker.registerAsset('mug', asset.root, asset.content);
    const visual = scene.children.find(
      (child) => child.userData.isWorkspaceAssetSelectionVisual
    ) as THREE.BoxHelper;
    const controller = makeController();

    picker.updateHover(controller);
    expect(visual.visible).toBe(true);
    expect((visual.material as THREE.LineBasicMaterial).color.getHex()).toBe(0xfbbf24);
    picker.setSelectedAsset('mug');
    expect((visual.material as THREE.LineBasicMaterial).color.getHex()).toBe(0x22d3ee);
    picker.setPaintingAsset('mug');
    expect((visual.material as THREE.LineBasicMaterial).color.getHex()).toBe(0xf97316);
    picker.updateHover(controller, {blocked: true});
    picker.setPaintingAsset(null);
    expect(visual.visible).toBe(true); // Selection remains visible after hover leaves.
  });

  it('round-trips the authored root transform through the persisted matrix', () => {
    const root = new THREE.Group();
    root.position.set(0.25, 1.1, -2.4);
    root.quaternion.setFromEuler(new THREE.Euler(0.2, -0.7, 0.1));
    root.scale.setScalar(0.65);
    root.updateMatrixWorld(true);
    const saved = JSON.parse(JSON.stringify(readAuthoredAssetTransform(root)));

    const restored = new THREE.Group();
    expect(applyAuthoredAssetTransform(restored, saved)).toBe(true);
    const roundTrip = readAuthoredAssetTransform(restored);
    expect(roundTrip).toHaveLength(16);
    roundTrip.forEach((value, index) => expect(value).toBeCloseTo(saved![index], 5));
    expect(applyAuthoredAssetTransform(restored, [1, 2, 3])).toBe(false);
  });
});
