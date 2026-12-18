import * as THREE from 'three';
import {MAX_SCALE_FACTOR, MIN_SCALE_FACTOR} from './AssetTransformState.js';

const MIN_START_SEPARATION = 0.02;
// Initial hand-to-surface acquisition margin; tune during headset validation.
const SOURCE_PROXIMITY = 0.2;
const MAX_TRACKING_STEP = 0.5;
const NUMERIC_EPSILON = 1e-8;
const MIN_ROTATION_SEPARATION = 0.005;
const ROTATION_DEAD_ZONE = THREE.MathUtils.degToRad(1);
const ROTATION_FULL_RESPONSE = THREE.MathUtils.degToRad(4);
const OPPOSITE_DIRECTION_DOT = Math.cos(THREE.MathUtils.degToRad(175));
const ROTATION_RESUME_DOT = Math.cos(THREE.MathUtils.degToRad(20));

export function isTransformSourceHeld(source) {
  // The scene updates before XR Blocks delivers selection-end events.
  return !!source && source.visible !== false &&
    source.userData?.connected !== false && source.userData?.selected !== false;
}

export function canClaimWorkspaceScale({
  assetId,
  activeAssetId,
  sourceType,
  blocked = false,
  painting = false,
  gizmoInteracting = false,
  scaleActive = false,
  toolsEnabled = true,
} = {}) {
  return (
    !!assetId &&
    assetId === activeAssetId &&
    !blocked &&
    !painting &&
    !gizmoInteracting &&
    !scaleActive &&
    toolsEnabled &&
    (sourceType === 'controller-ray' || sourceType === 'hand-ray')
  );
}

/** Owns the workspace's two-source transform gesture and authored-root writes. */
export class WorkspaceTwoHandScaleController {
  constructor({
    onTransformChanged = () => {},
    onGestureChanged = () => {},
  } = {}) {
    this.onTransformChanged = onTransformChanged;
    this.onGestureChanged = onGestureChanged;
    this.gesture = null;
    this.bounds = new THREE.Box3();
    this.objectBounds = new THREE.Box3();
    this.proximityBounds = new THREE.Box3();
    this.pivotWorld = new THREE.Vector3();
    this.pivotParent = new THREE.Vector3();
    this.pivotOffset = new THREE.Vector3();
    this.nextScale = new THREE.Vector3();
    this.nextPosition = new THREE.Vector3();
    this.parentInverse = new THREE.Matrix4();
    this.parentWorld = new THREE.Matrix4();
    this.positionA = new THREE.Vector3();
    this.positionB = new THREE.Vector3();
    this.spanDirection = new THREE.Vector3();
    this.rotationDelta = new THREE.Quaternion();
    this.nextQuaternion = new THREE.Quaternion();
  }

  isActive() {
    return !!this.gesture;
  }

  hasSource(source) {
    return (
      !!this.gesture &&
      (this.gesture.sourceA === source || this.gesture.sourceB === source)
    );
  }

  isSourceNearAsset(root, content, source, proximity = SOURCE_PROXIMITY, contactPoint = null) {
    if (
      !root?.visible ||
      !content ||
      !isTransformSourceHeld(source)
    ) {
      return false;
    }
    source.updateMatrixWorld?.(true);
    if (contactPoint) this.positionA.copy(contactPoint);
    else source.getWorldPosition(this.positionA);
    if (!isFiniteVector(this.positionA)) return false;
    getVisibleBounds(content, this.proximityBounds, this.objectBounds);
    if (this.proximityBounds.isEmpty()) return false;
    const nearestPoint = this.proximityBounds.clampPoint(
      this.positionA,
      this.pivotWorld
    );
    return (
      Number.isFinite(proximity) &&
      proximity >= 0 &&
      nearestPoint.distanceTo(this.positionA) <= proximity
    );
  }

  start(assetId, root, content, sourceA, sourceB) {
    if (
      this.gesture ||
      !assetId ||
      !root?.parent ||
      !content ||
      !isTransformSourceHeld(sourceA) ||
      !isTransformSourceHeld(sourceB) ||
      sourceA === sourceB ||
      !root.visible
    ) {
      return false;
    }

    sourceA.updateMatrixWorld?.(true);
    sourceB.updateMatrixWorld?.(true);
    sourceA.getWorldPosition(this.positionA);
    sourceB.getWorldPosition(this.positionB);
    if (!isFiniteVector(this.positionA) || !isFiniteVector(this.positionB)) {
      return false;
    }
    const initialDistance = this.positionA.distanceTo(this.positionB);
    if (
      !Number.isFinite(initialDistance) ||
      initialDistance < MIN_START_SEPARATION
    ) {
      return false;
    }

    root.parent.updateWorldMatrix(true, false);
    root.updateMatrixWorld(true);
    if (!isPositiveVector(root.scale) || !isFiniteQuaternion(root.quaternion)) {
      return false;
    }
    this.parentWorld.copy(root.parent.matrixWorld);
    const determinant = this.parentWorld.determinant();
    if (
      !Number.isFinite(determinant) ||
      Math.abs(determinant) < NUMERIC_EPSILON
    ) {
      return false;
    }
    this.parentInverse.copy(this.parentWorld).invert();
    const baselineDirection = this.spanDirection
      .subVectors(this.positionB, this.positionA)
      .transformDirection(this.parentInverse)
      .clone();
    if (!isFiniteVector(baselineDirection) || baselineDirection.lengthSq() === 0) {
      return false;
    }

    content.updateWorldMatrix(true, true);
    getVisibleBounds(content, this.bounds, this.objectBounds);
    if (this.bounds.isEmpty()) return false;
    this.bounds.getCenter(this.pivotWorld);
    if (!isFiniteVector(this.pivotWorld)) return false;

    const pivotLocal = root.worldToLocal(this.pivotWorld.clone());
    if (!isFiniteVector(pivotLocal)) return false;

    this.gesture = {
      assetId,
      root,
      parent: root.parent,
      sourceA,
      sourceB,
      inputSourceA: sourceA.inputSource,
      inputSourceB: sourceB.inputSource,
      baselineDistance: initialDistance,
      baselineDirection,
      baselineQuaternion: root.quaternion.clone(),
      baselineScale: root.scale.clone(),
      pivotWorld: this.pivotWorld.clone(),
      pivotLocal,
      lastDirection: baselineDirection.clone(),
      lastQuaternion: root.quaternion.clone(),
      rotationSuspended: false,
      lastPositionA: this.positionA.clone(),
      lastPositionB: this.positionB.clone(),
    };
    this.onGestureChanged(true, assetId);
    return true;
  }

  update() {
    const gesture = this.gesture;
    if (!gesture) return false;
    if (
      gesture.root.parent !== gesture.parent ||
      !gesture.root.visible ||
      !isTransformSourceHeld(gesture.sourceA) ||
      !isTransformSourceHeld(gesture.sourceB) ||
      gesture.sourceA.inputSource !== gesture.inputSourceA ||
      gesture.sourceB.inputSource !== gesture.inputSourceB
    ) {
      this.cancel();
      return false;
    }

    gesture.sourceA.updateMatrixWorld?.(true);
    gesture.sourceB.updateMatrixWorld?.(true);
    gesture.sourceA.getWorldPosition(this.positionA);
    gesture.sourceB.getWorldPosition(this.positionB);
    if (!isFiniteVector(this.positionA) || !isFiniteVector(this.positionB)) {
      this.cancel();
      return false;
    }
    if (
      this.positionA.distanceTo(gesture.lastPositionA) > MAX_TRACKING_STEP ||
      this.positionB.distanceTo(gesture.lastPositionB) > MAX_TRACKING_STEP
    ) {
      // A tracking discontinuity ends ownership. New pinches are required to restart.
      this.cancel();
      return false;
    }
    gesture.lastPositionA.copy(this.positionA);
    gesture.lastPositionB.copy(this.positionB);

    const distance = this.positionA.distanceTo(this.positionB);
    if (!Number.isFinite(distance)) {
      this.cancel();
      return false;
    }
    if (distance <= NUMERIC_EPSILON) {
      gesture.rotationSuspended = true;
      return false;
    }
    const factor = THREE.MathUtils.clamp(
      distance / gesture.baselineDistance,
      MIN_SCALE_FACTOR,
      MAX_SCALE_FACTOR
    );
    const scale = this.nextScale.copy(gesture.baselineScale).multiplyScalar(factor);
    if (!Number.isFinite(factor) || !isPositiveVector(scale)) {
      this.cancel();
      return false;
    }

    gesture.root.parent.updateWorldMatrix(true, false);
    this.parentWorld.copy(gesture.root.parent.matrixWorld);
    const determinant = this.parentWorld.determinant();
    if (
      !Number.isFinite(determinant) ||
      Math.abs(determinant) < NUMERIC_EPSILON
    ) {
      this.cancel();
      return false;
    }
    this.parentInverse.copy(this.parentWorld).invert();

    if (!this.updateRotation(gesture, distance)) {
      this.cancel();
      return false;
    }

    this.pivotParent.copy(gesture.pivotWorld).applyMatrix4(this.parentInverse);
    this.pivotOffset
      .copy(gesture.pivotLocal)
      .multiply(scale)
      .applyQuaternion(this.nextQuaternion);
    this.nextPosition.copy(this.pivotParent).sub(this.pivotOffset);
    if (!isFiniteVector(this.nextPosition)) {
      this.cancel();
      return false;
    }

    gesture.root.position.copy(this.nextPosition);
    gesture.root.quaternion.copy(this.nextQuaternion);
    gesture.root.scale.copy(scale);
    gesture.root.updateMatrix();
    gesture.root.updateMatrixWorld(true);
    this.onTransformChanged(gesture.root, gesture.assetId);
    return true;
  }

  updateRotation(gesture, distance) {
    if (distance < MIN_ROTATION_SEPARATION) {
      gesture.rotationSuspended = true;
      this.nextQuaternion.copy(gesture.lastQuaternion);
      return true;
    }

    // Apply the delta in the authored root's parent space, including any
    // nonuniform parent scale. Only span length is measured in world space.
    this.spanDirection
      .subVectors(this.positionB, this.positionA)
      .transformDirection(this.parentInverse);
    const dot = this.spanDirection.dot(gesture.baselineDirection);
    if (
      !Number.isFinite(dot) ||
      this.spanDirection.lengthSq() === 0 ||
      dot <= OPPOSITE_DIRECTION_DOT ||
      (gesture.rotationSuspended &&
        this.spanDirection.dot(gesture.lastDirection) < ROTATION_RESUME_DOT)
    ) {
      // A near reversal has no stable shortest axis. After a collapsed span,
      // resume only if the direction is close to the last reliable sample.
      return false;
    }

    const angle = Math.acos(THREE.MathUtils.clamp(dot, -1, 1));
    const weight = THREE.MathUtils.smoothstep(
      angle,
      ROTATION_DEAD_ZONE,
      ROTATION_FULL_RESPONSE
    );
    this.rotationDelta.setFromUnitVectors(gesture.baselineDirection, this.spanDirection);
    this.nextQuaternion.identity().slerp(this.rotationDelta, weight);
    this.nextQuaternion.multiply(gesture.baselineQuaternion);
    gesture.lastDirection.copy(this.spanDirection);
    gesture.lastQuaternion.copy(this.nextQuaternion);
    gesture.rotationSuspended = false;
    return true;
  }

  end(source) {
    if (!this.hasSource(source)) return false;
    this.finish();
    return true;
  }

  cancel(assetId = null) {
    if (!this.gesture || (assetId && this.gesture.assetId !== assetId)) {
      return false;
    }
    this.finish();
    return true;
  }

  finish() {
    const assetId = this.gesture?.assetId;
    if (!this.gesture) return;
    this.gesture = null;
    this.onGestureChanged(false, assetId);
  }
}

function isFiniteVector(vector) {
  return (
    Number.isFinite(vector.x) &&
    Number.isFinite(vector.y) &&
    Number.isFinite(vector.z)
  );
}

function isFiniteQuaternion(quaternion) {
  return (
    Number.isFinite(quaternion.x) &&
    Number.isFinite(quaternion.y) &&
    Number.isFinite(quaternion.z) &&
    Number.isFinite(quaternion.w) &&
    quaternion.lengthSq() > NUMERIC_EPSILON
  );
}

function isPositiveVector(vector) {
  return (
    isFiniteVector(vector) &&
    vector.x > NUMERIC_EPSILON &&
    vector.y > NUMERIC_EPSILON &&
    vector.z > NUMERIC_EPSILON
  );
}

function getVisibleBounds(content, bounds, objectBounds) {
  bounds.makeEmpty();
  content.updateWorldMatrix(true, true);
  content.traverseVisible((object) => {
    if (hasExcludedVisualAncestor(object, content)) return;
    const geometry = object.geometry;
    if (!geometry) return;
    const materials = Array.isArray(object.material)
      ? object.material
      : [object.material];
    if (
      materials.length &&
      materials.every((material) => material?.visible === false)
    ) {
      return;
    }
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (!geometry.boundingBox) return;
    objectBounds.copy(geometry.boundingBox).applyMatrix4(object.matrixWorld);
    bounds.union(objectBounds);
  });
}

function hasExcludedVisualAncestor(object, root) {
  let current = object;
  while (current) {
    if (current.userData?.isModelViewerHelper) {
      return true;
    }
    if (current === root) break;
    current = current.parent;
  }
  return false;
}
