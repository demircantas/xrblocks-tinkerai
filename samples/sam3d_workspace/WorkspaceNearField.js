import * as THREE from 'three';
import {displayedRanges, getTree, hasHelperAncestor, isEffectivelyVisible, visitTriangles} from './WorkspaceTriangleRanges.js';

/** Finds the closest displayed surface within a world-space hand tolerance. */
export function findNearFieldAsset(assets, point, tolerance, previousId, exitPadding = 0, matricesCurrent = false) {
  if (!point || !Number.isFinite(tolerance) || tolerance <= 0) return null;
  const bounds = new THREE.Box3();
  const triangle = new THREE.Triangle();
  const closest = new THREE.Vector3();
  const matrix = new THREE.Matrix4();
  const instanceMatrix = new THREE.Matrix4();
  let best = null;
  let distance = Infinity;

  for (const {assetId, content} of assets.values()) {
    const limit = tolerance + (assetId === previousId ? exitPadding : 0);
    if (!matricesCurrent) content.updateWorldMatrix(true, true);
    if (!isEffectivelyVisible(content)) continue;
    content.traverseVisible((displayed) => {
      if (!displayed.isMesh || !displayed.geometry?.attributes.position ||
          !displayed.material || hasHelperAncestor(displayed, content.parent)) return;
      const mesh = displayed.segmentationSource || displayed;
      const geometry = mesh.geometry;
      const index = geometry.index;
      const ranges = displayedRanges(geometry, mesh.material);
      if (!ranges.length) return;
      const prototype = mesh.isSkinnedMesh ? THREE.SkinnedMesh.prototype : THREE.Mesh.prototype;
      const tree = mesh.getVertexPosition === prototype.getVertexPosition ? getTree(mesh) : null;
      // The posed BVH already refreshed the skinned mesh's bind matrix.
      if (mesh.isSkinnedMesh && !tree) mesh.updateMatrixWorld(true);
      for (let instance = 0; instance < (mesh.isInstancedMesh ? mesh.count : 1); instance++) {
        matrix.copy(mesh.matrixWorld);
        if (mesh.isInstancedMesh) {
          mesh.getMatrixAt(instance, instanceMatrix);
          matrix.multiply(instanceMatrix);
        }
        // Animated bounds can differ from the bind pose.
        if (!mesh.isSkinnedMesh && !mesh.morphTargetInfluences?.length) {
          if (!geometry.boundingBox) geometry.computeBoundingBox();
          bounds.copy(geometry.boundingBox).applyMatrix4(matrix).expandByScalar(Math.min(limit, distance));
          if (!bounds.containsPoint(point)) continue;
        }
        // Test world bounds so nonuniform scales preserve the hand tolerance.
        const intersects = (box) => bounds.copy(box).applyMatrix4(matrix)
          .expandByScalar(Math.min(limit, distance)).containsPoint(point);
        function testIndices(start, end) {
          for (let i = start; i + 2 < end; i += 3) {
            mesh.getVertexPosition(index ? index.getX(i) : i, triangle.a).applyMatrix4(matrix);
            mesh.getVertexPosition(index ? index.getX(i + 1) : i + 1, triangle.b).applyMatrix4(matrix);
            mesh.getVertexPosition(index ? index.getX(i + 2) : i + 2, triangle.c).applyMatrix4(matrix);
            triangle.closestPointToPoint(point, closest);
            const candidateDistance = closest.distanceTo(point);
            if (candidateDistance > limit || candidateDistance > distance ||
                (candidateDistance === distance && best && assetId >= best.assetId)) continue;
            distance = candidateDistance;
            best ??= {nearField: true, point: new THREE.Vector3()};
            best.assetId = assetId;
            best.distance = distance;
            best.point.copy(closest);
          }
        }
        visitTriangles(tree, ranges, intersects, testIndices);
      }
    });
  }
  return best;
}
