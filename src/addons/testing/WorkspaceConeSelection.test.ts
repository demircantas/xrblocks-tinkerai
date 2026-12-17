import {describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {MeshBVH} from 'three-mesh-bvh';
import {WorkspaceAssetInteractionController} from '../../../samples/sam3d_workspace/WorkspaceAssetInteractionController.js';
import {findConeAssets} from '../../../samples/sam3d_workspace/WorkspaceConeSelection.js';

const forward = () =>
  new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1));

function assetAt(angle: number, depth: number, size = 0.002) {
  const root = new THREE.Group();
  const content = new THREE.Group();
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(size, size, size),
    new THREE.MeshBasicMaterial()
  );
  mesh.position.set(
    Math.tan(THREE.MathUtils.degToRad(angle)) * depth,
    0,
    -depth
  );
  root.add(content);
  content.add(mesh);
  return {root, content, mesh};
}

function controller() {
  const source = new THREE.Group();
  source.userData.connected = true;
  return source;
}

function makePicker(selectionMode = 'nearest', options = {}) {
  return new WorkspaceAssetInteractionController({
    sceneRoot: new THREE.Group(),
    outlinesEnabled: false,
    selectionMode,
    ...options,
  });
}

describe('workspace asset cone selection', () => {
  it('selects small off-axis surfaces within an angular tolerance at different distances', () => {
    const picker = makePicker('nearest', {coneHalfAngleDegrees: 3});
    const small = assetAt(2, 2);
    picker.registerAsset('small', small.root, small.content);
    const source = controller();
    expect(picker.pickHit(forward())).toBeNull();
    expect(picker.updateHover(source)).toBe('small');
    expect(picker.hoverHitsByController.get(source)?.conic).toBe(true);
    picker.coneHalfAngleDegrees = 1;
    expect(picker.updateHover(source)).toBeNull();
    small.mesh.position.set(Math.tan(THREE.MathUtils.degToRad(2)) * 20, 0, -20);
    picker.coneHalfAngleDegrees = 3;
    expect(picker.updateHover(source)).toBe('small');
    picker.coneHalfAngleDegrees = 0;
    expect(picker.updateHover(source)).toBeNull();
  });

  it.each(['nearest', 'cycle', 'chooser'])(
    'prefers a direct hit over a closer cone candidate in %s mode',
    (mode) => {
      const picker = makePicker(mode);
      const direct = assetAt(0, 5);
      const offAxis = assetAt(0.5, 1);
      picker.registerAsset('direct', direct.root, direct.content);
      picker.registerAsset('off-axis', offAxis.root, offAxis.content);
      expect(picker.updateHover(controller())).toBe('direct');
      expect(
        picker.collectSelectionHits(forward()).map((hit) => hit.assetId)
      ).toEqual(['direct']);
    }
  );

  it('ranks angular proximity before depth and limits chooser and cycle candidates to angular peers', () => {
    const onChoose = vi.fn();
    const picker = makePicker('chooser', {onChoose});
    for (const [id, angle, depth] of [
      ['best', 1, 4],
      ['peer', 1.1, 2],
      ['distractor', 2.5, 1],
      ['opposite', -1.1, 1.5],
    ] as const) {
      const asset = assetAt(angle, depth);
      picker.registerAsset(id, asset.root, asset.content);
    }
    const source = controller();
    expect(picker.updateHover(source)).toBe('peer');
    expect(picker.beginSelection(source)).toBe('peer');
    picker.endSelection(source, {released: true});
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(['peer', 'best'], source);
    picker.selectionMode = 'nearest';
    picker.removeController(source);
    expect(picker.updateHover(source)).toBe('best');
    picker.selectionMode = 'cycle';
    picker.setSelectedAsset('peer');
    expect(picker.updateHover(source)).toBe('best');
    picker.beginSelection(source);
    expect(picker.endSelection(source, {released: true})).toBe('best');
    expect(picker.updateHover(source)).toBe('peer');
  });

  it.each(['nearest', 'cycle', 'chooser'])(
    'holds %s hover through small aim changes and a pinch',
    (mode) => {
      const picker = makePicker(mode);
      const left = assetAt(-1, 2);
      const right = assetAt(1, 2);
      picker.registerAsset('left', left.root, left.content);
      picker.registerAsset('right', right.root, right.content);
      const source = controller();
      source.rotation.y = THREE.MathUtils.degToRad(0.1);
      expect(picker.updateHover(source)).toBe('left');
      source.rotation.y = THREE.MathUtils.degToRad(-0.1);
      expect(picker.updateHover(source)).toBe('left');
      expect(picker.beginSelection(source)).toBe('left');
      source.rotation.y = THREE.MathUtils.degToRad(-1);
      expect(picker.updateHover(source)).toBe('left');
      expect(picker.endSelection(source, {released: true})).toBe('left');
      expect(picker.updateHover(source)).toBe('right');
    }
  );

  it('keeps near contact and exact-only callers independent of cone fallback', () => {
    const picker = makePicker('near');
    const offAxis = assetAt(2, 2);
    const near = assetAt(35, 2, 0.1);
    picker.registerAsset('off-axis', offAxis.root, offAxis.content);
    picker.registerAsset('near', near.root, near.content);
    const source = controller();
    expect(picker.updateHover(source, {allowConic: false})).toBeNull();
    near.mesh.updateWorldMatrix(true, false);
    const point = near.mesh.getWorldPosition(new THREE.Vector3());
    point.x += 0.05;
    expect(picker.updateHover(source, {nearPoint: point})).toBe('near');
    expect(picker.hoverHitsByController.get(source)?.nearField).toBe(true);
    expect(picker.updateHover(source)).toBe('off-axis');
    expect(picker.beginSelection(source, {allowConic: false})).toBeNull();
    expect(picker.updateHover(source, {blocked: true})).toBeNull();
  });

  it.each([false, true])(
    'uses displayed transformed surfaces with a BVH = %s',
    (useBvh) => {
      const item = assetAt(2, 3, 0.01);
      item.root.position.y = 0.2;
      item.root.scale.set(2, 0.5, 1);
      item.mesh.position.x /= 2;
      item.mesh.position.y = -0.4;
      const tree = useBvh ? new MeshBVH(item.mesh.geometry) : null;
      if (tree) Object.assign(item.mesh.geometry, {boundsTree: tree});
      const spy = tree && vi.spyOn(tree, 'shapecast');
      const assets = new Map([
        ['item', {assetId: 'item', content: item.content}],
      ]);
      expect(
        findConeAssets(assets, forward(), 3).map(
          (hit: {assetId: string}) => hit.assetId
        )
      ).toEqual(['item']);
      if (spy) expect(spy).toHaveBeenCalled();
      item.mesh.material.visible = false;
      expect(findConeAssets(assets, forward(), 3)).toEqual([]);
      item.mesh.material.visible = true;
      item.mesh.userData.isModelViewerHelper = true;
      expect(findConeAssets(assets, forward(), 3)).toEqual([]);
      item.mesh.userData.isModelViewerHelper = false;
      item.root.visible = false;
      expect(findConeAssets(assets, forward(), 3)).toEqual([]);
    }
  );

  it('handles instanced meshes, draw ranges and material groups', () => {
    const geometry = new THREE.BoxGeometry(0.01, 0.01, 0.01);
    const mesh = new THREE.InstancedMesh(
      geometry,
      new THREE.MeshBasicMaterial(),
      2
    );
    mesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(1, 0, -2));
    mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(0.07, 0, -2));
    const content = new THREE.Group();
    content.add(mesh);
    const assets = new Map([['instances', {assetId: 'instances', content}]]);
    expect(findConeAssets(assets, forward(), 3)).toHaveLength(1);
    geometry.setDrawRange(0, 0);
    expect(findConeAssets(assets, forward(), 3)).toEqual([]);
    geometry.setDrawRange(0, Infinity);
    mesh.material = [new THREE.MeshBasicMaterial({visible: false})];
    expect(findConeAssets(assets, forward(), 3)).toEqual([]);
  });

  it('prunes dense static geometry and respects the displayed draw range', () => {
    const geometry = new THREE.PlaneGeometry(0.2, 0.2, 100, 100);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.position.set(0.15, 0, -2);
    const assets = new Map([['dense', {assetId: 'dense', content: mesh}]]);
    findConeAssets(assets, forward(), 3);
    const vertices = vi.spyOn(THREE.Vector3.prototype, 'fromBufferAttribute');
    const hits = findConeAssets(assets, forward(), 3);
    expect(hits).toHaveLength(1);
    expect(hits[0].angle).toBeCloseTo(Math.atan2(0.05, 2), 3);
    expect(vertices.mock.calls.length).toBeLessThan(geometry.index!.count / 2);
    vertices.mockRestore();
    geometry.setDrawRange(0, 3);
    expect(findConeAssets(assets, forward(), 3)).toEqual([]);
  });

  it('uses the displayed morph pose instead of stale static bounds', () => {
    const item = assetAt(10, 2, 0.01);
    const geometry = item.mesh.geometry;
    const target = geometry.getAttribute('position').clone();
    for (let i = 0; i < target.count; i++)
      target.setX(i, target.getX(i) - 0.28);
    geometry.morphAttributes.position = [target];
    item.mesh.updateMorphTargets();
    item.mesh.morphTargetInfluences![0] = 1;
    const assets = new Map([
      ['morph', {assetId: 'morph', content: item.content}],
    ]);
    const vertices = vi.spyOn(item.mesh, 'getVertexPosition');
    expect(findConeAssets(assets, forward(), 3)).toHaveLength(1);
    expect(vertices).toHaveBeenCalledTimes(target.count);
    expect(findConeAssets(assets, forward(), 3)).toHaveLength(1);
    expect(vertices).toHaveBeenCalledTimes(target.count);
    item.mesh.morphTargetInfluences![0] = 0;
    expect(findConeAssets(assets, forward(), 3)).toEqual([]);
  });

  it('rebuilds cached bounds when vertex data changes', () => {
    const item = assetAt(2, 2, 0.01);
    const assets = new Map([
      ['item', {assetId: 'item', content: item.content}],
    ]);
    expect(findConeAssets(assets, forward(), 3)).toHaveLength(1);
    const position = item.mesh.geometry.getAttribute('position');
    for (let i = 0; i < position.count; i++)
      position.setX(i, position.getX(i) + 1);
    position.needsUpdate = true;
    expect(findConeAssets(assets, forward(), 3)).toEqual([]);
    for (let i = 0; i < position.count; i++)
      position.setX(i, position.getX(i) - 1);
    position.needsUpdate = true;
    expect(findConeAssets(assets, forward(), 3)).toHaveLength(1);
  });
});
