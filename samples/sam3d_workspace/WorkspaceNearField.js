import * as THREE from 'three';
import {CHUNK_INDICES, displayedRanges, getChunks, visitChunks} from './WorkspaceTriangleRanges.js';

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
    if (!isVisible(content)) continue;
    content.traverseVisible((mesh) => {
      if (!mesh.isMesh || !mesh.geometry?.attributes.position ||
          !mesh.material || isHelper(mesh, content)) return;
      if (mesh.isSkinnedMesh) mesh.updateMatrixWorld(true);
      for (let instance = 0; instance < (mesh.isInstancedMesh ? mesh.count : 1); instance++) {
        matrix.copy(mesh.matrixWorld);
        if (mesh.isInstancedMesh) {
          mesh.getMatrixAt(instance, instanceMatrix);
          matrix.multiply(instanceMatrix);
        }
        const geometry = mesh.geometry;
        // Animated bounds can differ from the bind pose.
        if (!mesh.isSkinnedMesh && !mesh.morphTargetInfluences?.length) {
          if (!geometry.boundingBox) geometry.computeBoundingBox();
          bounds.copy(geometry.boundingBox).applyMatrix4(matrix).expandByScalar(Math.min(limit, distance));
          if (!bounds.containsPoint(point)) continue;
        }
        const index = geometry.index;
        const count = index?.count ?? geometry.attributes.position.count;
        const ranges = displayedRanges(geometry, mesh.material);
        const staticMesh = !mesh.isSkinnedMesh && !mesh.morphTargetInfluences?.length &&
          mesh.getVertexPosition === THREE.Mesh.prototype.getVertexPosition;
        const chunks = staticMesh && count > CHUNK_INDICES && ranges.length
          ? getChunks(geometry.attributes.position, index) : null;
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
        for (const {start, end} of ranges) {
          if (chunks && start % 3 === 0) visitChunks(chunks, start, end, intersects, testIndices);
          else testIndices(start, end);
        }
      }
    });
  }
  return best;
}

function isVisible(object) {
  for (let current = object; current; current = current.parent) if (!current.visible) return false;
  return true;
}

function isHelper(object, root) {
  for (let current = object; current; current = current.parent) {
    if (current.userData?.isModelViewerHelper || current.userData?.isWorkspaceAssetSelectionVisual) return true;
    if (current === root) break;
  }
  return false;
}
