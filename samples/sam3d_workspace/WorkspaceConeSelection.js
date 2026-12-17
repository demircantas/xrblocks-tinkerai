import * as THREE from 'three';
import {updatePose} from './WorkspaceMeshPose.js';
import {attributeVersion, displayedRanges, getChunks, visitChunks} from './WorkspaceTriangleRanges.js';

const boundsCache = new WeakMap();
const posedPositions = new WeakMap();
const vertex = new THREE.Vector3();

/** Finds angularly close displayed surfaces after the central ray has missed. */
export function findConeAssets(
  assets,
  ray,
  halfAngleDegrees,
  {previousId = null, exitDegrees = 0, matricesCurrent = false} = {}
) {
  if (
    !ray ||
    !Number.isFinite(halfAngleDegrees) ||
    halfAngleDegrees <= 0 ||
    ray.direction.lengthSq() === 0
  )
    return [];
  const angle = THREE.MathUtils.degToRad(Math.min(halfAngleDegrees, 45));
  const exit = THREE.MathUtils.degToRad(
    Math.max(0, Number.isFinite(exitDegrees) ? exitDegrees : 0)
  );
  const direction = ray.direction.clone().normalize();
  const world = new THREE.Matrix4();
  const instanceMatrix = new THREE.Matrix4();
  const bounds = new THREE.Box3();
  const halfSize = new THREE.Vector3();
  const radialDirection = new THREE.Vector3();
  const triangle = new THREE.Triangle();
  const relative = new THREE.Vector3();
  const edge = new THREE.Vector3();
  const point = new THREE.Vector3();
  const candidates = [];

  function intersectsCone(box, limit) {
    if (box.isEmpty()) return false;
    box.getSize(halfSize).multiplyScalar(0.5);
    box.getCenter(relative).sub(ray.origin);
    const depth = relative.dot(direction);
    if (depth + boxSupport(direction) < 0) return false;
    radialDirection.copy(relative).addScaledVector(direction, -depth);
    const radial = radialDirection.length();
    if (radial === 0) return true;
    // A plane tangent to the cone on the side of the box center is a
    // conservative rejection test. Use the box extent along its normal.
    const cos = Math.cos(limit);
    const sin = Math.sin(limit);
    radialDirection
      .multiplyScalar(cos / radial)
      .addScaledVector(direction, -sin);
    return radial * cos - depth * sin <= boxSupport(radialDirection) + 1e-9;
  }

  function boxSupport(normal) {
    return (
      Math.abs(normal.x) * halfSize.x +
      Math.abs(normal.y) * halfSize.y +
      Math.abs(normal.z) * halfSize.z
    );
  }

  for (const {assetId, content} of assets.values()) {
    if (!effectivelyVisible(content)) continue;
    if (!matricesCurrent) content.updateWorldMatrix(true, true);
    const limit = angle + (assetId === previousId ? exit : 0);
    let best = null;
    let bestSlope = Math.tan(limit) ** 2;
    let bestDistanceSquared = Infinity;

    // The angular optimum on a triangle outside the central ray lies on an
    // edge. Test its endpoints and the stationary point of the angle along it.
    function testPoint(a, u) {
      point.copy(a).addScaledVector(edge, u);
      relative.copy(point).sub(ray.origin);
      const depth = relative.dot(direction);
      if (depth <= 0) return;
      const distanceSquared = relative.lengthSq();
      const depthSquared = depth * depth;
      const slope = Math.max(0, distanceSquared - depthSquared) / depthSquared;
      if (
        slope > bestSlope ||
        (slope === bestSlope && distanceSquared >= bestDistanceSquared)
      )
        return;
      bestSlope = slope;
      bestDistanceSquared = distanceSquared;
      if (!best) best = {assetId, point: new THREE.Vector3(), conic: true};
      best.distance = Math.sqrt(distanceSquared);
      best.angle = Math.atan(Math.sqrt(slope));
      best.point.copy(point);
    }

    function testEdge(a, b) {
      relative.copy(a).sub(ray.origin);
      edge.copy(b).sub(a);
      const aa = relative.lengthSq();
      const av = relative.dot(edge);
      const vv = edge.lengthSq();
      const ad = relative.dot(direction);
      const vd = edge.dot(direction);
      const denominator = vd * av - ad * vv;
      const t = denominator === 0 ? 0 : (ad * av - vd * aa) / denominator;
      testPoint(a, 0);
      if (t > 0 && t < 1) testPoint(a, t);
    }

    function testTriangle(localTriangle) {
      triangle.a.copy(localTriangle.a).applyMatrix4(world);
      triangle.b.copy(localTriangle.b).applyMatrix4(world);
      triangle.c.copy(localTriangle.c).applyMatrix4(world);
      testEdge(triangle.a, triangle.b);
      testEdge(triangle.b, triangle.c);
      testEdge(triangle.c, triangle.a);
    }

    content.traverseVisible((mesh) => {
      if (
        !mesh.isMesh ||
        !mesh.geometry?.attributes.position ||
        !mesh.material ||
        !mesh.layers.isEnabled(0) ||
        helperAncestor(mesh, content)
      )
        return;
      const geometry = mesh.geometry;
      const ranges = displayedRanges(geometry, mesh.material);
      if (!ranges.length) return;
      const dynamic =
        mesh.isSkinnedMesh || !!mesh.morphTargetInfluences?.length;
      const position = dynamic
        ? getPosedPosition(mesh)
        : geometry.attributes.position;
      const index = geometry.index;
      const alignedRanges = ranges.every(({start}) => start % 3 === 0);
      const tree = !dynamic && geometry.boundsTree;
      for (
        let instance = 0;
        instance < (mesh.isInstancedMesh ? mesh.count : 1);
        instance++
      ) {
        world.copy(mesh.matrixWorld);
        if (mesh.isInstancedMesh) {
          mesh.getMatrixAt(instance, instanceMatrix);
          world.multiply(instanceMatrix);
        }
        bounds.copy(localBounds(geometry, position)).applyMatrix4(world);
        if (!intersectsCone(bounds, best?.angle ?? limit)) continue;
        if (tree?.shapecast && alignedRanges) {
          tree.shapecast({
            intersectsBounds: (box) =>
              intersectsCone(
                bounds.copy(box).applyMatrix4(world),
                best?.angle ?? limit
              ),
            intersectsTriangle: (tri, index) => {
              const offset = index * 3;
              if (
                ranges.some(
                  ({start, end}) => offset >= start && offset + 2 < end
                )
              )
                testTriangle(tri);
              return false;
            },
          });
          continue;
        }
        function testIndices(start, end) {
          for (let i = start; i + 2 < end; i += 3) {
            triangle.a.fromBufferAttribute(position, index ? index.getX(i) : i);
            triangle.b.fromBufferAttribute(
              position,
              index ? index.getX(i + 1) : i + 1
            );
            triangle.c.fromBufferAttribute(
              position,
              index ? index.getX(i + 2) : i + 2
            );
            testTriangle(triangle);
          }
        }
        const intersects = (box) =>
          intersectsCone(bounds.copy(box).applyMatrix4(world), best?.angle ?? limit);
        const chunks = alignedRanges ? getChunks(position, index) : null;
        for (const {start, end} of ranges) {
          if (chunks) visitChunks(chunks, start, end, intersects, testIndices);
          else testIndices(start, end);
        }
      }
    });
    if (best) candidates.push(best);
  }
  return candidates.sort(
    (a, b) =>
      a.angle - b.angle ||
      a.distance - b.distance ||
      (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0)
  );
}

function localBounds(geometry, position) {
  const index = geometry.index;
  const version = attributeVersion(position);
  const cached = boundsCache.get(position);
  if (
    cached?.position === position &&
    cached.version === version &&
    cached.index === index &&
    cached.indexVersion === index?.version
  )
    return cached.box;
  let box;
  if (
    !cached &&
    position === geometry.attributes.position &&
    geometry.boundingBox
  )
    box = geometry.boundingBox.clone();
  else box = new THREE.Box3().setFromBufferAttribute(position);
  boundsCache.set(position, {
    position,
    version,
    index,
    indexVersion: index?.version,
    box,
  });
  return box;
}

function getPosedPosition(mesh) {
  const geometry = mesh.geometry;
  const source = geometry.attributes.position;
  const version = attributeVersion(source);
  let cached = posedPositions.get(mesh);
  if (
    !cached ||
    cached.geometry !== geometry ||
    cached.sourceAttribute !== source
  ) {
    cached = {
      source: mesh,
      sourceAttribute: source,
      geometry,
      position: new THREE.BufferAttribute(
        new Float32Array(source.count * 3),
        3
      ),
    };
    posedPositions.set(mesh, cached);
  }
  const poseChanged = updatePose(cached);
  if (poseChanged || cached.version !== version) {
    for (let i = 0; i < source.count; i++) {
      mesh.getVertexPosition(i, vertex);
      cached.position.setXYZ(i, vertex.x, vertex.y, vertex.z);
    }
    cached.position.needsUpdate = true;
    cached.version = version;
  }
  return cached.position;
}

function effectivelyVisible(object) {
  for (let current = object; current; current = current.parent)
    if (!current.visible) return false;
  return true;
}

function helperAncestor(object, root) {
  for (let current = object; current; current = current.parent) {
    if (
      current.userData?.isModelViewerHelper ||
      current.userData?.isWorkspaceAssetSelectionVisual
    )
      return true;
    if (current === root) break;
  }
  return false;
}
