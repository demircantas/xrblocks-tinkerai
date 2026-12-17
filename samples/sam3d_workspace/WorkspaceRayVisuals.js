import * as THREE from 'three';

const worldRay = new THREE.Ray();
const localRay = new THREE.Ray();
const inverse = new THREE.Matrix4();
const point = new THREE.Vector3();

/** Finds the visible card under the aim for presentation over labels and gaps. */
export function findWorkspaceCardAimHit(controller, cards) {
  controller.getWorldPosition(worldRay.origin);
  worldRay.direction.set(0, 0, -1).transformDirection(controller.matrixWorld);
  let nearest = null;
  for (const card of cards) {
    const {width, height} = card?.size ?? {};
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      !card.visible ||
      card.ignoreReticleRaycast
    )
      continue;
    card.updateWorldMatrix(true, false);
    localRay
      .copy(worldRay)
      .applyMatrix4(inverse.copy(card.matrixWorld).invert());
    if (localRay.direction.z >= -1e-8) continue;
    const depth = -localRay.origin.z / localRay.direction.z;
    if (depth < 0) continue;
    localRay.at(depth, point);
    // Workspace cards use the SDK's centered anchor.
    if (Math.abs(point.x) > width / 2 || Math.abs(point.y) > height / 2)
      continue;
    point.applyMatrix4(card.matrixWorld);
    const distance = point.distanceTo(worldRay.origin);
    if (!nearest || distance < nearest.distance) {
      if (!nearest) nearest = {point: new THREE.Vector3()};
      nearest.object = card;
      nearest.distance = distance;
      nearest.point.copy(point);
    }
  }
  return nearest;
}

/** Updates the SDK's controller line along its local aiming direction. */
export function updateWorkspaceRayVisual(
  controller,
  {suppressed = false, uiDistance = null, defaultLength = 3.5} = {}
) {
  if (!controller) return;
  const tracked =
    controller.userData?.connected === true && controller.visible !== false;
  const length =
    Number.isFinite(defaultLength) && defaultLength > 0 ? defaultLength : 3.5;
  const distance = Number.isFinite(uiDistance) ? uiDistance : length;
  for (const child of controller.children) {
    if (!child.isControllerRayVisual) continue;
    child.visible = tracked && !suppressed;
    const nextLength = Math.max(distance, 0.02);
    if (child.visible && child.scale.z !== nextLength) {
      child.scale.z = nextLength;
      child.updateWorldMatrix(false, false);
    }
    // A one-pixel line remains readable without obscuring small surfaces.
    if (
      child.material?.isLineBasicMaterial &&
      !child.userData.workspaceRayStyled
    ) {
      child.material.transparent = true;
      child.material.opacity = 0.55;
      child.material.depthWrite = false;
      child.material.needsUpdate = true;
      child.userData.workspaceRayStyled = true;
    }
  }
}
