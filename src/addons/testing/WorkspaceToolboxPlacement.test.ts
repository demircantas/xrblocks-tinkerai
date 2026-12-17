import {describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {WorkspaceToolboxPlacement} from '../../../samples/sam3d_workspace/WorkspaceToolboxPlacement.js';

function asset(
  parent: THREE.Group,
  position: [number, number, number],
  size = 0.2
) {
  const root = new THREE.Group();
  root.position.set(...position);
  const content = new THREE.Group();
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(size, size, size),
    new THREE.MeshBasicMaterial()
  );
  content.add(mesh);
  root.add(content);
  parent.add(root);
  return {root, content, mesh};
}

describe('workspace toolbox placement', () => {
  it('follows translation and transformed bounds on the same world-space side', () => {
    const scene = new THREE.Group();
    const {root, content, mesh} = asset(scene, [0, 0, -1]);
    mesh.scale.x = 2;
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', root, content);
    const viewer = new THREE.Matrix4();
    const first = placement.update('a', viewer).position.clone();
    expect(first.x).toBeCloseTo(0.445);
    root.position.x += 0.04;
    expect(placement.update('a', viewer).position.x).toBeCloseTo(
      first.x + 0.04
    );
    root.rotation.y = Math.PI / 2;
    root.scale.setScalar(1.5);
    const transformed = placement.update('a', viewer);
    expect(transformed.position.x).toBeCloseTo(0.435);
    expect(transformed.position.z).toBeCloseTo(-1);
    expect(
      new THREE.Vector3(0, 1, 0).applyQuaternion(transformed.rotation).y
    ).toBeCloseTo(1);
  });

  it('switches around a blocker, then returns to its close edge after it moves away', () => {
    const scene = new THREE.Group();
    const selected = asset(scene, [0, 0, -1]);
    const blocker = asset(scene, [0.34, 0, -1.3], 0.25);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', selected.root, selected.content);
    placement.refreshAsset('b', blocker.root, blocker.content);
    const viewer = new THREE.Matrix4();
    const initial = placement.update('a', viewer).position.clone();
    expect(initial.x).toBeGreaterThan(0);
    blocker.root.position.z = -0.74;
    const clear = placement.update('a', viewer, false, 120).position.clone();
    expect(clear.x).toBeCloseTo(-initial.x);
    expect(clear.z).toBeCloseTo(initial.z);
    blocker.root.position.z = -1.3;
    viewer.makeRotationY(0.15);
    expect(
      placement.update('a', viewer, false, 240).position.distanceTo(initial)
    ).toBeCloseTo(0);
  });

  it('keeps the toolbox on the asset depth plane and follows its size changes', () => {
    const {root, content} = asset(new THREE.Group(), [0, 0, -1]);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', root, content);
    const initial = placement.update('a', new THREE.Matrix4()).position.clone();
    expect(initial.z).toBeCloseTo(-1);
    root.scale.setScalar(3);
    const scaled = placement.update(
      'a',
      new THREE.Matrix4(),
      false,
      16
    ).position;
    expect(scaled.z).toBeCloseTo(-1);
    expect(Math.abs(scaled.x)).toBeGreaterThan(Math.abs(initial.x));
  });

  it('hides when every nearby toolbox position would enter viewer space and recovers afterward', () => {
    const {root, content} = asset(new THREE.Group(), [0, 0, -1]);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', root, content);
    const viewer = new THREE.Matrix4();
    expect(placement.update('a', viewer)).not.toBeNull();

    root.position.z = -0.2;
    expect(placement.update('a', viewer, false, 120)).toBeNull();
    expect(placement.visible).toBe(false);

    root.position.z = -1;
    expect(placement.update('a', viewer, false, 240)).not.toBeNull();
  });

  it('tries a vertical edge when a neighboring asset and a panel obstruct the sides', () => {
    const scene = new THREE.Group();
    const placement = new WorkspaceToolboxPlacement();
    for (const [id, x, z, size] of [
      ['a', 0, -1, 0.2],
      ['b', 0.31, -0.75, 0.2],
    ] as const) {
      const {root, content} = asset(scene, [x, 0, z], size);
      placement.refreshAsset(id, root, content);
    }
    const panel = Object.assign(new THREE.Group(), {
      size: {width: 0.3, height: 0.2},
    });
    panel.position.set(-0.28, 0, -0.75);
    placement.setUiCards([panel]);
    const result = placement.update('a', new THREE.Matrix4());
    expect(result.position.y).toBeCloseTo(0.255);
    expect(result.position.z).toBeCloseTo(-1);
  });

  it('uses separate hide and show angles and keeps the same anchor after looking away', () => {
    const {root, content} = asset(new THREE.Group(), [0, 0, -1]);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', root, content);
    const view = (degrees: number) =>
      new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(degrees));
    expect(placement.update('a', view(40))).toBeNull();
    const initial = placement.update('a', view(30)).position.clone();
    expect(placement.update('a', view(40)).position.equals(initial)).toBe(true);
    expect(placement.update('a', view(50))).toBeNull();
    expect(placement.update('a', view(40))).toBeNull();
    expect(placement.update('a', view(-30)).position.equals(initial)).toBe(
      true
    );
  });

  it('stays visible when looking directly at the toolbox beyond the asset visibility cone', () => {
    const {root, content} = asset(new THREE.Group(), [0, 0, -1]);
    root.scale.setScalar(10);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', root, content);
    const toolbox = placement.update('a', new THREE.Matrix4());
    expect(toolbox).not.toBeNull();

    const angleToToolbox = Math.atan2(
      toolbox!.position.x,
      -toolbox!.position.z
    );
    expect(angleToToolbox).toBeGreaterThan(THREE.MathUtils.degToRad(45));
    const lookingAtToolbox = new THREE.Matrix4().makeRotationY(-angleToToolbox);
    expect(
      placement
        .update('a', lookingAtToolbox)
        ?.position.equals(toolbox!.position)
    ).toBe(true);

    expect(
      placement.update('a', new THREE.Matrix4().makeRotationY(Math.PI))
    ).toBeNull();
  });

  it('holds the pose during a captured press even when the viewer looks away', () => {
    const {root, content} = asset(new THREE.Group(), [0, 0, -1]);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', root, content);
    const viewer = new THREE.Matrix4();
    const initial = placement.update('a', viewer).position.clone();
    root.position.x = 0.2;
    viewer.makeRotationY(Math.PI / 2);
    expect(placement.update('a', viewer, true).position.equals(initial)).toBe(
      true
    );
    expect(placement.update('a', viewer)).toBeNull();
    expect(placement.update('a', viewer.identity()).position.x).toBeCloseTo(
      initial.x + 0.2
    );
  });

  it('refreshes displayed bounds and releases removed assets', () => {
    const scene = new THREE.Group();
    const parent = new THREE.Group();
    parent.position.set(0.2, 0.1, -0.2);
    parent.rotation.y = 0.4;
    scene.add(parent);
    const {root, content, mesh} = asset(parent, [0, 0, -1]);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', root, content);
    const initial = placement.assets.get('a').center.clone();
    mesh.visible = false;
    placement.refreshAsset('a', root, content);
    expect(placement.assets.has('a')).toBe(false);
    mesh.visible = true;
    mesh.position.x = 1;
    placement.refreshAsset('a', root, content);
    expect(placement.assets.get('a').center.x).toBeCloseTo(initial.x + 1);
    placement.update('a', new THREE.Matrix4());
    placement.removeAsset('a');
    expect(placement.update('a', new THREE.Matrix4())).toBeNull();
  });

  it('reuses scanned matrices but refreshes blockers on a deferred check', () => {
    const scene = new THREE.Group();
    const selected = asset(scene, [0, 0, -1]);
    const blocker = asset(scene, [0.34, 0, -1.3], 0.25);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', selected.root, selected.content);
    placement.refreshAsset('b', blocker.root, blocker.content);
    const update = vi.spyOn(blocker.root, 'updateWorldMatrix');
    const viewer = new THREE.Matrix4();
    expect(placement.update('a', viewer).position.x).toBeGreaterThan(0);
    expect(update).toHaveBeenCalledTimes(1);
    selected.root.position.y = 0.01;
    placement.update('a', viewer, true, 120);
    blocker.root.position.z = -0.74;
    expect(placement.update('a', viewer, false, 130).position.x).toBeLessThan(0);
    placement.removeAsset('b');
    placement.update('a', viewer, false, 140);
    expect(placement.sceneMatrices.has(blocker.root)).toBe(false);
    expect(placement.occluders).toHaveLength(0);
    placement.dispose();
    expect(placement.sceneMatrices.size).toBe(0);
  });

  it('avoids geometry traversal while idle', () => {
    const scene = new THREE.Group();
    const {root, content} = asset(scene, [0, 0, -1]);
    const placement = new WorkspaceToolboxPlacement();
    placement.refreshAsset('a', root, content);
    const traverse = vi.spyOn(content, 'traverseVisible');
    const viewer = new THREE.Matrix4();
    placement.update('a', viewer);
    for (let i = 0; i < 60; i++) placement.update('a', viewer);
    expect(traverse).not.toHaveBeenCalled();
  });
});
