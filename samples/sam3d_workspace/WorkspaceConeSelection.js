import * as THREE from 'three';
import {
  attributeVersion,
  displayedRanges,
  hasHelperAncestor,
  isEffectivelyVisible,
  queryPosition,
  getTree,
} from './WorkspaceTriangleRanges.js';

const boundsCache = new WeakMap();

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
    if (!isEffectivelyVisible(content)) continue;
    if (!matricesCurrent) content.updateWorldMatrix(true, true);
    const limit = angle + (assetId === previousId ? exit : 0);
    let best = null;
    let bestSlope = Math.tan(limit) ** 2;
    let bestDistanceSquared = Infinity;
    let bestOffset = -1;
    let offset = 0;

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
        (slope === bestSlope &&
          (distanceSquared > bestDistanceSquared ||
            (distanceSquared === bestDistanceSquared && offset >= bestOffset)))
      )
        return;
      bestOffset = offset;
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

    content.traverseVisible((displayed) => {
      if (
        !displayed.isMesh ||
        !displayed.geometry?.attributes.position ||
        !displayed.material ||
        !displayed.layers.isEnabled(0) ||
        hasHelperAncestor(displayed, content.parent)
      )
        return;
      const mesh = displayed.segmentationSource || displayed;
      const geometry = mesh.geometry;
      const ranges = displayedRanges(geometry, mesh.material);
      if (!ranges.length) return;
      const position = queryPosition(mesh);
      const index = geometry.index;
      const tree = getTree(mesh, position);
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
        for (const {start, end} of ranges) {
          // Earlier groups and instances win ties. Within a group use the
          // original triangle offset, independent of spatial traversal order.
          bestOffset = -1;
          if (tree && start % 3 === 0) {
            tree.shapecast({
              intersectsBounds: (box) =>
                intersectsCone(
                  bounds.copy(box).applyMatrix4(world),
                  best?.angle ?? limit
                ),
              intersectsTriangle: (tri, index) => {
                offset = index * 3;
                if (offset >= start && offset + 2 < end) testTriangle(tri);
                return false;
              },
            });
            continue;
          }
          for (let i = start; i + 2 < end; i += 3) {
            offset = i;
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
