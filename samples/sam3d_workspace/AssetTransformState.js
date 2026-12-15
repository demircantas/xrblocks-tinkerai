import * as THREE from 'three';

// Scale factors match the original TransformGizmoController behavior.
export const MIN_SCALE_FACTOR = 0.01;
export const MAX_SCALE_FACTOR = 50;

/**
 * The authored asset root is the workspace's canonical transform owner.
 * Interaction implementations must write user transforms to this object so
 * snapshots and restored poses use the same coordinate frame.
 */
export function readAuthoredAssetTransform(assetRoot, fallback = null) {
  if (!assetRoot) return fallback;
  assetRoot.updateMatrixWorld(true);
  return assetRoot.matrixWorld.toArray();
}

/** Restores a persisted world pose to an asset root parented by the scene. */
export function applyAuthoredAssetTransform(assetRoot, transformArray) {
  if (!assetRoot || !Array.isArray(transformArray) || transformArray.length !== 16) {
    return false;
  }
  const matrix = new THREE.Matrix4().fromArray(transformArray);
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  matrix.decompose(position, quaternion, scale);
  assetRoot.position.copy(position);
  assetRoot.quaternion.copy(quaternion);
  assetRoot.scale.copy(scale);
  assetRoot.updateMatrix();
  assetRoot.updateMatrixWorld(true);
  return true;
}
