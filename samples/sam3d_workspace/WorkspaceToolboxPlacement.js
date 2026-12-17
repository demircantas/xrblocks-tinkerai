import * as THREE from 'three';
import {hasHelperAncestor} from './WorkspaceTriangleRanges.js';

export const TOOLBOX_SIZE = Object.freeze({width: 0.42, height: 0.24});

const UP = new THREE.Vector3(0, 1, 0);
const GAP = 0.035;
const CHECK_INTERVAL_MS = 120;
const TRANSFORM_EPSILON = 1e-5;
const OCCLUSION_ORIGIN_EPSILON = 1e-4;
const MIN_VIEWER_CLEARANCE =
  0.24 + Math.hypot(TOOLBOX_SIZE.width / 2, TOOLBOX_SIZE.height / 2);
const SAMPLE_OFFSETS = [-0.49, 0, 0.49];
const SHOW_DOT = Math.cos(THREE.MathUtils.degToRad(35));
const HIDE_DOT = Math.cos(THREE.MathUtils.degToRad(45));

/** Places the toolbox on one world-space side of the selected asset's bounds. */
export class WorkspaceToolboxPlacement {
  constructor() {
    this.assets = new Map();
    this.uiCards = [];
    this.gizmo = null;
    this.occluders = [];
    this.selection = null;
    this.visible = false;
    this.hasAnchor = false;
    this.side = new THREE.Vector3();
    this.homeSide = new THREE.Vector3();
    this.hasHome = false;
    this.nextCheck = 0;
    this.sceneDirty = true;
    this.pendingSceneCheck = true;
    this.pendingAnchorUpdate = false;
    this.sceneMatrices = new Map();
    this.nextSceneScan = 0;
    this.scannedScene = false;
    this.sceneMovedRoots = new Set();
    this.front = new THREE.Vector3();
    this.right = new THREE.Vector3();
    this.candidates = Array.from({length: 4}, () => new THREE.Vector3());
    this.candidatePosition = new THREE.Vector3();
    this.candidateRotation = new THREE.Quaternion();
    this.cardRight = new THREE.Vector3();
    this.target = new THREE.Vector3();
    this.localTarget = new THREE.Vector3();
    this.hit = new THREE.Vector3();
    this.occlusionProbe = new THREE.Vector3();
    this.ray = new THREE.Ray();
    this.center = new THREE.Vector3();
    this.eye = new THREE.Vector3();
    this.forward = new THREE.Vector3();
    this.toAsset = new THREE.Vector3();
    this.toToolbox = new THREE.Vector3();
    this.facingPoint = new THREE.Vector3();
    this.inverse = new THREE.Matrix4();
    this.transform = new THREE.Matrix4();
    this.box = new THREE.Box3();
    this.placement = {
      position: new THREE.Vector3(),
      rotation: new THREE.Quaternion(),
    };
  }

  refreshAsset(id, root, content) {
    if (!root || !content) return;
    root.updateWorldMatrix(true, true);
    if (Math.abs(root.matrixWorld.determinant()) < 1e-12) {
      this.removeAsset(id);
      return;
    }
    this.inverse.copy(root.matrixWorld).invert();
    const bounds = new THREE.Box3();
    content.traverseVisible((mesh) => {
      if (!mesh.isMesh || !mesh.geometry || hasHelperAncestor(mesh, content))
        return;
      const materials = Array.isArray(mesh.material)
        ? mesh.material
        : [mesh.material];
      if (!materials.some((material) => material && material.visible !== false))
        return;
      // Instanced and skinned meshes have bounds of their own.
      const owner =
        mesh.isInstancedMesh || mesh.isSkinnedMesh ? mesh : mesh.geometry;
      if (mesh.isSkinnedMesh || !owner.boundingBox) owner.computeBoundingBox();
      if (!owner.boundingBox || owner.boundingBox.isEmpty()) return;
      this.transform.multiplyMatrices(this.inverse, mesh.matrixWorld);
      bounds.union(
        this.box.copy(owner.boundingBox).applyMatrix4(this.transform)
      );
    });
    if (bounds.isEmpty()) this.removeAsset(id);
    else
      this.assets.set(id, {
        root,
        center: bounds.getCenter(new THREE.Vector3()),
        bounds,
        halfSize: bounds.getSize(new THREE.Vector3()).multiplyScalar(0.5),
        worldToLocal: new THREE.Matrix4(),
        localEye: new THREE.Vector3(),
      });
    this.sceneDirty = true;
    if (id === this.selection) this.pendingAnchorUpdate = true;
    this.nextCheck = 0;
  }

  setUiCards(cards) {
    this.uiCards = cards.filter(Boolean).map((root) => ({
      root,
      bounds: new THREE.Box3(),
      worldToLocal: new THREE.Matrix4(),
      localEye: new THREE.Vector3(),
    }));
    this.sceneDirty = true;
    this.nextCheck = 0;
  }

  setGizmo(root, bounds) {
    this.gizmo =
      root && bounds?.isEmpty?.() === false
        ? {
            root,
            bounds,
            worldToLocal: new THREE.Matrix4(),
            localEye: new THREE.Vector3(),
          }
        : null;
    this.sceneDirty = true;
    this.nextCheck = 0;
  }

  removeAsset(id) {
    this.assets.delete(id);
    this.sceneDirty = true;
    if (this.selection === id) this.update(null, null);
  }

  dispose() {
    this.assets.clear();
    this.uiCards.length = 0;
    this.gizmo = null;
    this.occluders.length = 0;
    this.sceneMatrices.clear();
    this.sceneMovedRoots.clear();
  }

  trackSceneTransforms(selectedRoot, now) {
    const explicitlyDirty = this.sceneDirty;
    let changed = explicitlyDirty;
    this.sceneDirty = false;
    this.sceneMovedRoots.clear();
    const rememberTransform = (root) => {
      let snapshot = this.sceneMatrices.get(root);
      if (!snapshot) {
        snapshot = {matrix: new Float64Array(16), visible: root.visible};
        this.sceneMatrices.set(root, snapshot);
        changed = true;
      } else {
        const elements = root.matrixWorld.elements;
        for (let index = 0; index < 16; index++) {
          if (
            Math.abs(elements[index] - snapshot.matrix[index]) >
            TRANSFORM_EPSILON
          ) {
            changed = true;
            this.sceneMovedRoots.add(root);
            break;
          }
        }
        if (snapshot.visible !== root.visible) {
          changed = true;
          this.sceneMovedRoots.add(root);
        }
      }
      const elements = root.matrixWorld.elements;
      for (let index = 0; index < 16; index++)
        snapshot.matrix[index] = elements[index];
      snapshot.visible = root.visible;
    };

    if (selectedRoot) {
      selectedRoot.updateWorldMatrix(true, false);
      rememberTransform(selectedRoot);
    }
    this.scannedScene = explicitlyDirty || now >= this.nextSceneScan;
    if (!this.scannedScene) return changed;

    this.nextSceneScan = now + CHECK_INTERVAL_MS;
    // Only registration changes can add or remove monitored roots.
    if (explicitlyDirty) {
      const roots = new Set();
      for (const asset of this.assets.values()) roots.add(asset.root);
      for (const card of this.uiCards) roots.add(card.root);
      if (this.gizmo) roots.add(this.gizmo.root);
      for (const root of this.sceneMatrices.keys()) {
        if (!roots.has(root)) this.sceneMatrices.delete(root);
      }
      for (const root of roots) {
        if (!this.sceneMatrices.has(root)) this.sceneMatrices.set(root, null);
      }
    }
    for (const root of this.sceneMatrices.keys()) {
      if (root === selectedRoot) continue;
      root.updateWorldMatrix(true, false);
      rememberTransform(root);
    }
    return changed;
  }

  update(id, viewerWorld, locked = false, now = 0) {
    const selected = this.assets.get(id);
    const sceneChanged = this.trackSceneTransforms(selected?.root, now);
    if (sceneChanged) this.pendingSceneCheck = true;
    if (id !== this.selection) {
      this.selection = id;
      this.hasAnchor = false;
      this.hasHome = false;
      this.pendingAnchorUpdate = false;
      this.visible = false;
    }
    if (!selected || !viewerWorld) {
      this.visible = false;
      return null;
    }
    const rootMatrix = selected.root.matrixWorld;
    this.center.copy(selected.center).applyMatrix4(rootMatrix);
    this.eye.setFromMatrixPosition(viewerWorld);
    this.forward.set(0, 0, -1).transformDirection(viewerWorld);
    this.toAsset.subVectors(this.center, this.eye).normalize();
    const selectedMoved = this.sceneMovedRoots.has(selected.root);
    if (selectedMoved) this.pendingAnchorUpdate = true;
    if (locked && this.visible && this.hasAnchor) {
      if (!this.isPositionSafe(this.placement.position)) {
        this.visible = false;
        return null;
      }
      return this.placement;
    }
    if (this.hasAnchor && this.pendingAnchorUpdate) {
      this.positionAtEdge(selected, this.side, this.placement.position);
      this.faceViewer(this.placement.position, this.placement.rotation);
      this.pendingAnchorUpdate = false;
    }
    if ((!this.hasAnchor || this.pendingSceneCheck) && now >= this.nextCheck) {
      this.nextCheck = now + CHECK_INTERVAL_MS;
      const placed = this.checkNearbyPositions(selected);
      // Scratch entries must not retain removed previews while deselected.
      this.occluders.length = 0;
      if (!placed) {
        this.visible = false;
        return null;
      }
      this.pendingSceneCheck = false;
    }
    if (!this.hasAnchor) {
      this.visible = false;
      return null;
    }
    // Keep the card's world position anchored while turning its readable face
    // toward the viewer, so walking around it doesn't leave a blank back side.
    this.faceViewer(this.placement.position, this.placement.rotation);
    const anchorSafe =
      !this.hasAnchor || this.isPositionSafe(this.placement.position);
    if (!anchorSafe) {
      this.visible = false;
      return null;
    }
    this.toToolbox.subVectors(this.placement.position, this.eye).normalize();
    const threshold = this.visible ? HIDE_DOT : SHOW_DOT;
    const assetViewDot = this.toAsset.dot(this.forward);
    const toolboxViewDot = this.hasAnchor
      ? this.toToolbox.dot(this.forward)
      : -1;
    this.visible = Math.max(assetViewDot, toolboxViewDot) >= threshold;
    return this.visible ? this.placement : null;
  }

  positionAtEdge(selected, side, position) {
    const halfDimension =
      side.y === 0 ? TOOLBOX_SIZE.width / 2 : TOOLBOX_SIZE.height / 2;
    // Keep the toolbox on the asset-center plane; lateral offsets provide
    // clearance without pushing the controls toward the viewer.
    position
      .copy(this.center)
      .addScaledVector(side, extentAlong(selected, side) + GAP + halfDimension);
  }

  faceViewer(position, rotation) {
    this.facingPoint.set(this.eye.x, position.y, this.eye.z);
    if (position.distanceToSquared(this.facingPoint) > 1e-6) {
      this.transform.lookAt(this.facingPoint, position, UP);
      rotation.setFromRotationMatrix(this.transform);
    }
  }

  checkNearbyPositions(selected) {
    this.refreshOccluders();
    this.front.copy(this.toAsset).negate();
    this.front.y = 0;
    if (this.front.lengthSq() < 1e-6) this.front.set(0, 0, 1);
    this.front.normalize();
    this.right.crossVectors(UP, this.front);
    this.candidates[0].copy(this.right);
    this.candidates[1].copy(this.right).negate();
    this.candidates[2].copy(UP);
    this.candidates[3].copy(UP).negate();

    if (!this.hasHome) {
      this.homeSide.copy(this.candidates[0]);
      this.hasHome = true;
    }

    const {position, rotation} = this.placement;
    const current =
      this.hasAnchor && this.isPositionSafe(position)
        ? this.blockedSamples(position, rotation)
        : Infinity;
    if (current === 0) {
      // An alternate edge may have been needed around an obstruction. Return
      // to the original close edge once it is clear.
      if (!this.side.equals(this.homeSide)) {
        this.positionAtEdge(selected, this.homeSide, this.candidatePosition);
        this.faceViewer(this.candidatePosition, this.candidateRotation);
        if (
          this.isPositionSafe(this.candidatePosition) &&
          this.blockedSamples(
            this.candidatePosition,
            this.candidateRotation
          ) === 0
        ) {
          this.side.copy(this.homeSide);
          position.copy(this.candidatePosition);
          rotation.copy(this.candidateRotation);
        }
      }
      return true;
    }

    // Retain the current position unless a different edge meaningfully improves access.
    let best = current;
    let bestSide = null;
    for (const side of this.candidates) {
      this.positionAtEdge(selected, side, this.candidatePosition);
      this.faceViewer(this.candidatePosition, this.candidateRotation);
      if (!this.isPositionSafe(this.candidatePosition)) continue;
      const blocked = this.blockedSamples(
        this.candidatePosition,
        this.candidateRotation
      );
      if (blocked >= best) continue;
      best = blocked;
      bestSide = side;
      if (best === 0) break;
    }
    if (bestSide && (best === 0 || current - best >= 2)) {
      this.side.copy(bestSide);
      this.hasAnchor = true;
      this.positionAtEdge(selected, this.side, position);
      this.faceViewer(position, rotation);
      return true;
    }
    return bestSide !== null || current !== Infinity;
  }

  refreshOccluders() {
    this.occluders.length = 0;
    for (const asset of this.assets.values()) {
      if (asset.root.visible) this.addOccluder(asset);
    }
    for (const card of this.uiCards) {
      const {visible, size} = card.root;
      if (
        !visible ||
        !Number.isFinite(size?.width) ||
        !Number.isFinite(size?.height)
      )
        continue;
      card.bounds.min.set(-size.width / 2, -size.height / 2, -0.005);
      card.bounds.max.set(size.width / 2, size.height / 2, 0.005);
      this.addOccluder(card);
    }
    if (this.gizmo?.root.visible) this.addOccluder(this.gizmo);
  }

  isPositionSafe(position) {
    // A sideways head movement can bring the card closer than the asset.
    return position.distanceTo(this.eye) >= MIN_VIEWER_CLEARANCE;
  }

  addOccluder(entry) {
    // A deferred check (e.g. after a press) can fall between scene scans.
    if (!this.scannedScene) entry.root.updateWorldMatrix(true, false);
    entry.worldToLocal.copy(entry.root.matrixWorld).invert();
    entry.localEye.copy(this.eye).applyMatrix4(entry.worldToLocal);
    this.occluders.push(entry);
  }

  blockedSamples(position, rotation) {
    this.cardRight.set(1, 0, 0).applyQuaternion(rotation);
    let blocked = 0;
    for (const x of SAMPLE_OFFSETS) {
      for (const y of SAMPLE_OFFSETS) {
        if (this.sampleBlocked(position, x, y)) {
          // Keep the interactive center clear even if that means accepting a
          // little more edge overlap at the alternate position.
          blocked += x === 0 && y === 0 ? 10 : 1;
        }
      }
    }
    return blocked;
  }

  sampleBlocked(position, x, y) {
    this.target
      .copy(position)
      .addScaledVector(this.cardRight, x * TOOLBOX_SIZE.width)
      .addScaledVector(UP, y * TOOLBOX_SIZE.height);
    for (const asset of this.occluders) {
      this.localTarget.copy(this.target).applyMatrix4(asset.worldToLocal);
      // A segment entirely outside any one slab cannot reach the box.
      const {min, max} = asset.bounds;
      const a = asset.localEye;
      const b = this.localTarget;
      if (
        (a.x < min.x && b.x < min.x) || (a.x > max.x && b.x > max.x) ||
        (a.y < min.y && b.y < min.y) || (a.y > max.y && b.y > max.y) ||
        (a.z < min.z && b.z < min.z) || (a.z > max.z && b.z > max.z)
      ) continue;
      this.ray.origin.copy(asset.localEye);
      this.ray.direction
        .subVectors(this.localTarget, asset.localEye)
        .normalize();
      if (asset.bounds.containsPoint(this.localTarget)) return true;
      if (asset.bounds.containsPoint(asset.localEye)) {
        this.ray.at(OCCLUSION_ORIGIN_EPSILON, this.occlusionProbe);
        if (!isStrictlyInsideBounds(asset.bounds, this.occlusionProbe))
          continue;
      }
      if (
        this.ray.intersectBox(asset.bounds, this.hit) &&
        this.hit.distanceToSquared(asset.localEye) >
          OCCLUSION_ORIGIN_EPSILON ** 2 &&
        this.hit.distanceToSquared(asset.localEye) <
          this.localTarget.distanceToSquared(asset.localEye)
      ) {
        return true;
      }
    }
    return false;
  }
}

function extentAlong({root, halfSize}, {x, y, z}) {
  const m = root.matrixWorld.elements;
  return (
    Math.abs(x * m[0] + y * m[1] + z * m[2]) * halfSize.x +
    Math.abs(x * m[4] + y * m[5] + z * m[6]) * halfSize.y +
    Math.abs(x * m[8] + y * m[9] + z * m[10]) * halfSize.z
  );
}

function isStrictlyInsideBounds(bounds, point) {
  const epsilon = 1e-7;
  return (
    point.x > bounds.min.x + epsilon &&
    point.x < bounds.max.x - epsilon &&
    point.y > bounds.min.y + epsilon &&
    point.y < bounds.max.y - epsilon &&
    point.z > bounds.min.z + epsilon &&
    point.z < bounds.max.z - epsilon
  );
}
