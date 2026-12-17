import * as THREE from 'three';
import {describe, expect, it, vi} from 'vitest';

import {Script} from '../../core/Script.js';
import {ScriptsManager} from '../../core/components/ScriptsManager.js';
import type {Controller} from '../../input/Controller.js';
import {Interaction} from '../../interaction/Interaction.js';
import {Reticle} from '../../interaction/reticle/Reticle.js';
import {WorkspaceAssetChooser} from '../../../samples/sam3d_workspace/WorkspaceAssetChooser.js';

vi.mock('xrblocks', async () => ({
  Script: (await import('../../core/Script.js')).Script,
}));

describe('workspace asset chooser', () => {
  it('renders above nearby assets and owns clicks until it closes', async () => {
    const scene = new THREE.Scene();
    const workspace = new Script();
    const globalStart = vi.fn();
    const globalEnd = vi.fn();
    workspace.onSelectStart = globalStart;
    workspace.onSelectEnd = globalEnd;
    scene.add(workspace);

    const asset = new THREE.Group();
    const material = new THREE.MeshBasicMaterial({color: 0x55aaff});
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), material);
    mesh.position.z = -0.3;
    asset.add(mesh);
    const otherControl = new Script();
    const controlStart = vi.fn();
    otherControl.onObjectSelectStart = controlStart;
    otherControl.add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.1)));
    otherControl.position.z = -0.2;
    workspace.add(asset, otherControl);

    const choose = vi.fn();
    const visibility = vi.fn();
    const chooser = new WorkspaceAssetChooser(workspace, 300, {
      onChoose: choose,
      onVisibilityChange: visibility,
    });
    const controller = new THREE.Object3D() as Controller;
    controller.userData.connected = true;
    const initialRay = chooser.rayFromController(controller)!;
    expect(chooser.open(['first', 'second'], new Map([
      ['first', {content: asset}], ['second', {content: asset}],
    ]), initialRay)).toBe(true);
    const group = chooser.group!;
    const materials: THREE.Material[] = [];
    group.traverse((object: THREE.Object3D) => {
      if (object instanceof THREE.Mesh) materials.push(object.material as THREE.Material);
    });
    const reticle = new Reticle();
    expect(group.renderOrder).toBe(0);
    for (const tile of chooser.targets) {
      expect(tile.renderOrder).toBeGreaterThan(1_000_000_000);
      expect(tile.renderOrder).toBeLessThan(reticle.renderOrder);
    }
    expect(materials.some((entry) => entry.depthFunc === THREE.AlwaysDepth)).toBe(true);
    expect(materials.some((entry) => entry !== material && entry.transparent)).toBe(true);
    expect(material.transparent).toBe(false);
    expect(material.depthFunc).toBe(THREE.LessEqualDepth);
    expect(asset.xb?.pointerEvents).toBe('none');
    expect(otherControl.xb?.pointerEvents).toBe('none');
    expect(visibility).toHaveBeenLastCalledWith(true);
    const lateControl = new THREE.Group();
    lateControl.xb = {pointerEvents: 'auto'};
    workspace.add(lateControl);
    expect(lateControl.xb.pointerEvents).toBe('none');
    otherControl.xb!.pointerEvents = 'auto';
    chooser.updateHover([]);
    expect(otherControl.xb!.pointerEvents).toBe('none');

    const callbacks = new ScriptsManager(async () => {});
    const interaction = new Interaction({callbacks, scene});
    await callbacks.syncScriptsWithScene(scene);
    const update = (selected: boolean) => {
      const ray = chooser.rayFromController(controller)!;
      interaction.update({raySources: [{controller, sourceType: 'controller-ray', ray, selected}], directTouches: []});
    };
    scene.updateMatrixWorld(true);
    update(false);
    expect(interaction.getResolvedRay(controller)?.surface).toBe(chooser.panel);
    const tile = chooser.targets[1];
    const direction = tile.getWorldPosition(new THREE.Vector3()).normalize();
    controller.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), direction);
    update(false);
    expect(interaction.getResolvedRay(controller)?.surface).toBe(tile);
    update(true);
    update(false);
    expect(choose).toHaveBeenCalledExactlyOnceWith('second');
    expect(controlStart).not.toHaveBeenCalled();
    expect(globalStart).not.toHaveBeenCalled();
    expect(globalEnd).not.toHaveBeenCalled();
    expect(chooser.group).toBeNull();
    expect(asset.xb).toBeUndefined();
    expect(otherControl.xb?.pointerEvents).toBe('auto');
    expect(lateControl.xb?.pointerEvents).toBe('auto');
    expect(visibility).toHaveBeenLastCalledWith(false);
    interaction.clear();
    reticle.dispose();
    await callbacks.dispose();
  });
});
