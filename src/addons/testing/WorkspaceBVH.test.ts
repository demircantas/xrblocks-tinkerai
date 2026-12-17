import {afterEach, describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {WorkspaceAssetInteractionController} from '../../../samples/sam3d_workspace/WorkspaceAssetInteractionController.js';
import * as ranges from '../../../samples/sam3d_workspace/WorkspaceTriangleRanges.js';
import {findNearFieldAsset} from '../../../samples/sam3d_workspace/WorkspaceNearField.js';

function scrambledSphere() {
  const geometry = new THREE.SphereGeometry(0.5, 48, 24);
  const indices = geometry.index!.array;
  let seed = 453;
  for (let i = indices.length - 3; i > 0; i -= 3) {
    seed = (seed * 16807) % 2147483647;
    const j = Math.floor((seed / 2147483647) * (i / 3)) * 3;
    for (let k = 0; k < 3; k++) {
      [indices[i + k], indices[j + k]] = [indices[j + k], indices[i + k]];
    }
  }
  return geometry;
}

function compareWithScan(query: () => unknown) {
  const accelerated = query();
  const spy = vi.spyOn(ranges, 'getTree').mockReturnValue(null);
  const reference = query();
  expect(spy).toHaveBeenCalled();
  spy.mockRestore();
  expect(accelerated).toEqual(reference);
}

const ray = new THREE.Ray(
  new THREE.Vector3(0.01, 0.02, 0),
  new THREE.Vector3(0, 0, -1)
);

describe('workspace indirect BVH', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['cycle', 'chooser', 'near', 'nearest'])(
    'matches linear %s picking and depth ties',
    (selectionMode) => {
      const picker = new WorkspaceAssetInteractionController({
        selectionMode,
        outlinesEnabled: false,
        nearFieldEnabled: true,
      });
      const mesh = new THREE.Mesh(scrambledSphere());
      mesh.position.z = -2;
      mesh.scale.set(1.2, 0.85, 0.6);
      mesh.rotation.y = 0.35;
      const indices = mesh.geometry.index!.array.slice();
      const copy = mesh.clone();
      picker.registerAsset('b', mesh, mesh);
      picker.registerAsset('a', copy, copy);
      picker.setSelectedAsset('a');
      const tree = ranges.getTree(mesh);
      expect(tree?.indirect).toBe(true);
      expect(ranges.getTree(copy)).toBe(tree);
      expect(
        picker
          .collectSelectionHits(ray)
          .map((hit: {assetId: string}) => hit.assetId)
      ).toEqual(['a', 'b']);
      const inside = new THREE.Ray(mesh.position.clone(), ray.direction);
      for (const side of [THREE.FrontSide, THREE.BackSide, THREE.DoubleSide]) {
        mesh.material.side = side;
        compareWithScan(() => [
          picker.getSelectionHit(ray),
          picker.getSelectionHit(inside),
          picker.collectSelectionHits(inside),
        ]);
      }
      picker.unregisterAsset('a');
      mesh.position.x = 0.65;
      const tip = new THREE.Vector3(0.08, 0, -2);
      expect(picker.coneHits(ray)).toHaveLength(1);
      expect(findNearFieldAsset(picker.assets, tip, 0.1)).toBeTruthy();
      compareWithScan(() => [
        picker.coneHits(ray),
        findNearFieldAsset(picker.assets, tip, 0.1),
      ]);
      expect(ranges.getTree(mesh)).toBe(tree);
      expect(mesh.geometry.index!.array).toEqual(indices);
      picker.dispose();
    }
  );

  it('preserves segmentation indices across view changes, refits, disposal and reload', () => {
    const picker = new WorkspaceAssetInteractionController({
      outlinesEnabled: false,
    });
    const geometry = scrambledSphere();
    const mesh = new THREE.Mesh(geometry);
    mesh.position.z = -2;
    picker.registerAsset('one', mesh, mesh);
    const tree = ranges.getTree(mesh);
    const kept = geometry.index!.array.slice(0, 3600);
    geometry.setIndex(new THREE.BufferAttribute(kept.slice(), 1));
    const segmented = ranges.getTree(mesh);
    expect(segmented).not.toBe(tree);
    geometry.setDrawRange(60, 3000);
    geometry.translate(0.02, 0, 0);
    compareWithScan(() => picker.collectSelectionHits(ray));
    expect(ranges.getTree(mesh)).toBe(segmented);
    expect(geometry.index!.array).toEqual(kept);
    geometry.index!.array.reverse();
    geometry.index!.needsUpdate = true;
    const updated = ranges.getTree(mesh);
    expect(updated).not.toBe(segmented);
    compareWithScan(() => picker.collectSelectionHits(ray));
    picker.unregisterAsset('one');
    geometry.dispose();
    picker.registerAsset('one', mesh, mesh);
    expect(ranges.getTree(mesh)).not.toBe(updated);
    compareWithScan(() => picker.collectSelectionHits(ray));
    picker.dispose();
  });

  it('refits independently posed skinned copies without indexing non-indexed geometry', () => {
    const geometry = scrambledSphere().toNonIndexed();
    const count = geometry.attributes.position.count;
    geometry.setAttribute(
      'skinIndex',
      new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4)
    );
    const weights = new THREE.Float32BufferAttribute(
      new Float32Array(count * 4),
      4
    );
    for (let i = 0; i < count; i++) weights.setX(i, 1);
    geometry.setAttribute('skinWeight', weights);
    const picker = new WorkspaceAssetInteractionController({
      selectionMode: 'cycle',
      outlinesEnabled: false,
    });
    const meshes = ['a', 'b'].map((id) => {
      const mesh = new THREE.SkinnedMesh(geometry);
      const bone = new THREE.Bone();
      mesh.add(bone);
      mesh.bind(new THREE.Skeleton([bone]));
      mesh.position.z = -2;
      picker.registerAsset(id, mesh, mesh);
      return mesh;
    });
    const tree = ranges.getTree(meshes[0]);
    expect(tree).not.toBe(ranges.getTree(meshes[1]));
    expect(picker.collectSelectionHits(ray)).toHaveLength(2);
    meshes[0].skeleton.bones[0].position.z = 0.25;
    meshes[0].updateMatrixWorld(true);
    compareWithScan(() => picker.collectSelectionHits(ray));
    expect(picker.collectSelectionHits(ray)[0].distance).toBeLessThan(1.3);
    expect(ranges.getTree(meshes[0])).toBe(tree);
    expect(geometry.index).toBeNull();
    picker.dispose();
  });
});
