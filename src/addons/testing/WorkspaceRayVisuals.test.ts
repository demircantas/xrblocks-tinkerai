import {describe, expect, it} from 'vitest';
import * as THREE from 'three';
import {ControllerRayVisual} from '../../input/components/ControllerRayVisual.js';
import {WorkspaceAssetInteractionController} from '../../../samples/sam3d_workspace/WorkspaceAssetInteractionController.js';
import {updateWorkspaceRayVisual} from '../../../samples/sam3d_workspace/WorkspaceRayVisuals.js';

describe('workspace aiming ray', () => {
  it('shows a thin default ray and ends at a UI hit', () => {
    const source = new THREE.Group();
    source.userData.connected = true;
    const visual = new ControllerRayVisual();
    const unrelated = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(),
        new THREE.Vector3(0, 0, -1),
      ])
    );
    source.add(visual, unrelated);
    updateWorkspaceRayVisual(source, {defaultLength: 4});
    expect(visual.visible).toBe(true);
    expect(visual.scale.z).toBe(4);
    expect(visual.material.opacity).toBeLessThan(1);
    expect(unrelated.scale.z).toBe(1);
    updateWorkspaceRayVisual(source, {uiDistance: 1});
    expect(visual.scale.z).toBe(1);
    updateWorkspaceRayVisual(source);
    expect(visual.scale.z).toBe(3.5);
  });

  it('suppresses untracked, disconnected and interaction-owned rays, then restores them', () => {
    const source = new THREE.Group();
    const visual = new ControllerRayVisual();
    source.add(visual);
    updateWorkspaceRayVisual(source);
    expect(visual.visible).toBe(false);
    source.userData.connected = true;
    source.visible = false;
    updateWorkspaceRayVisual(source);
    expect(visual.visible).toBe(false);
    source.visible = true;
    updateWorkspaceRayVisual(source, {suppressed: true, uiDistance: 1});
    expect(visual.visible).toBe(false);
    updateWorkspaceRayVisual(source);
    expect(visual.visible).toBe(true);
    source.userData.connected = false;
    updateWorkspaceRayVisual(source);
    expect(visual.visible).toBe(false);
  });

  it('aligns the visible line with the selection ray under a rotated parent', () => {
    const parent = new THREE.Group();
    parent.position.set(1, 2, 3);
    parent.rotation.set(0.2, 0.8, 0.1);
    const source = new THREE.Group();
    source.position.set(0.2, 0.4, -0.1);
    source.rotation.set(-0.1, 0.4, 0.3);
    source.userData.connected = true;
    const visual = new ControllerRayVisual();
    source.add(visual);
    parent.add(source);
    const picker = new WorkspaceAssetInteractionController({
      sceneRoot: parent,
      outlinesEnabled: false,
    });
    const ray = picker.rayFromController(source)!;
    updateWorkspaceRayVisual(source, {defaultLength: 3});
    visual.updateWorldMatrix(true, false);
    const start = new THREE.Vector3(0, 0, 0).applyMatrix4(visual.matrixWorld);
    const end = new THREE.Vector3(0, 0, -1).applyMatrix4(visual.matrixWorld);
    expect(start.distanceTo(ray.origin)).toBeCloseTo(0, 8);
    expect(end.distanceTo(ray.at(3, new THREE.Vector3()))).toBeCloseTo(0, 8);
  });

  it('uses the latest XR pose matrix when a hit changes the line length', () => {
    const source = new THREE.Group();
    source.matrixAutoUpdate = false;
    source.userData.connected = true;
    const visual = new ControllerRayVisual();
    source.add(visual);
    const applyPose = (angle: number, x: number) => {
      source.matrix.makeRotationY(angle).setPosition(x, 1, 0);
      source.updateMatrixWorld(true);
    };
    applyPose(0, 0);
    updateWorkspaceRayVisual(source);
    applyPose(Math.PI / 2, 2);
    updateWorkspaceRayVisual(source, {uiDistance: 1});
    const origin = new THREE.Vector3().setFromMatrixPosition(
      visual.matrixWorld
    );
    const tip = new THREE.Vector3(0, 0, -1).applyMatrix4(visual.matrixWorld);
    expect(origin.toArray()).toEqual([2, 1, 0]);
    expect(tip.distanceTo(new THREE.Vector3(1, 1, 0))).toBeLessThan(1e-8);
  });
});
