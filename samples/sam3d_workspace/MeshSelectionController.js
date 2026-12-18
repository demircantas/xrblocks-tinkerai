import * as THREE from 'three';
import * as xb from 'xrblocks';
import {MarchingCubes} from 'three/addons/objects/MarchingCubes.js';
import {SegmentationDeltaBuilder} from './WorkspaceSegmentationHistory.js';

const DEFAULT_PROXIMITY = 0.03;
export const DEFAULT_BRUSH_RADIUS = 0.08;
const DEFAULT_STAMP_INTERVAL_MS = 12;
const DEFAULT_SAMPLE_STEP_DISTANCE = 0.015;
export const MIN_BRUSH_RADIUS = 0.01;
export const MAX_BRUSH_RADIUS = 0.1;
const IDLE_BRUSH_OPACITY = 0.24;
const ACTIVE_BRUSH_OPACITY = 0.45;
const STATUS_INTERVAL_MS = 120;
const SCULPT_RESOLUTION = 28;
const SCULPT_SUBTRACT = 12;
const SCULPT_MAX_POLYGONS = 12000;
const USE_DEBUG_SPHERE_BRUSH = true;
const DEBUG_SPHERE_INITIAL_CAPACITY = 64;
const DEBUG_SPHERE_WIDTH_SEGMENTS = 8;
const DEBUG_SPHERE_HEIGHT_SEGMENTS = 6;
const MIN_STROKE_POINT_DISTANCE = 0.001;
const STROKE_FILTER_MIN_ALPHA = 0.18;
const STROKE_FILTER_MAX_ALPHA = 0.72;
const STROKE_TURN_MAX_ANGLE = Math.PI * 0.5;
const STROKE_SPEED_REFERENCE = 0.45;

const MAX_IDLE_PREVIEW_SPHERES = 2;
const IDLE_PREVIEW_POSITION_EPSILON = 0.001;

const IDENTITY_QUATERNION = new THREE.Quaternion();
const NO_RAYCAST = () => {};

// Consecutive stamps are usually close together. Bound runs once on release
// so a distant vertex can skip entire sections of a long stroke.
function buildStrokeBounds(points, radius, start = 0, end = points.length) {
  const bounds = new THREE.Box3();
  if (end - start <= 12) {
    for (let i = start; i < end; i++) bounds.expandByPoint(points[i]);
    return {bounds: bounds.expandByScalar(radius), start, end};
  }
  const middle = Math.floor((start + end) / 2);
  const left = buildStrokeBounds(points, radius, start, middle);
  const right = buildStrokeBounds(points, radius, middle, end);
  return {bounds: bounds.union(left.bounds).union(right.bounds), left, right};
}

function touchesStroke(vertex, points, radiusSq, run) {
  if (run && !run.bounds.containsPoint(vertex)) return false;
  if (run?.left) {
    return touchesStroke(vertex, points, radiusSq, run.left) ||
      touchesStroke(vertex, points, radiusSq, run.right);
  }
  const end = run?.end ?? points.length;
  for (let i = run?.start ?? 0; i < end; i++) {
    if (vertex.distanceToSquared(points[i]) <= radiusSq) return true;
  }
  return false;
}

export class MeshSelectionController {
  constructor({
    sceneRoot,
    getHandBrushPoint = () => null,
    segmentationHistory = null,
    onSelectionChanged = () => {},
    onStatus = () => {},
  }) {
    this.sceneRoot = sceneRoot;
    this.getHandBrushPoint = getHandBrushPoint;
    this.segmentationHistory = segmentationHistory;
    this.onSelectionChanged = onSelectionChanged;
    this.onStatus = onStatus;

    this.overlay = new THREE.Group();
    this.overlay.ignoreReticleRaycast = true;
    this.overlay.matrixAutoUpdate = false;
    this.sceneRoot.add(this.overlay);

    this.raycaster = new THREE.Raycaster();
    this.selectionBrushRadius = DEFAULT_BRUSH_RADIUS;
    this.visualBrushRadius = DEFAULT_BRUSH_RADIUS;
    this.proximity = DEFAULT_PROXIMITY;
    this.paintMode = 'discard';
    this.stampIntervalMs = DEFAULT_STAMP_INTERVAL_MS;
    this.sampleStepDistance = DEFAULT_SAMPLE_STEP_DISTANCE;

    this.activeAssetId = null;
    this.activeModel = null;
    this.contentRoot = null;
    this.meshes = [];
    this.meshMetaByNodePath = new Map();
    this.meshByNodePath = new Map();
    this.isDrawMode = false;
    this.isPinching = false;
    this.activePinchSource = null;
    this.activePinchInputSource = null;
    this.implicitKeepAll = true;
    this.totalVertexCount = 0;
    this.selectedVertexCount = 0;
    this.strokeWorldPoints = [];
    this.sculptMesh = null;
    this.sculptSphereGeometry = null;
    this.sculptSphereMaterial = null;
    this.sculptSphereCapacity = 0;
    this.sculptBounds = new THREE.Box3();
    this.sculptBoundsMin = new THREE.Vector3();
    this.sculptBoundsCenter = new THREE.Vector3();
    this.sculptBoundsSize = 1;
    this.lastStampTimeMs = 0;
    this.lastStatusTimeMs = 0;
    this.filteredStrokePoint = null;

    this._tmpRotation = new THREE.Matrix4();
    this._tmpWorldPoint = new THREE.Vector3();
    this._tmpLocalPoint = new THREE.Vector3();
    this._tmpRayDirection = new THREE.Vector3();
    this._tmpRayOrigin = new THREE.Vector3();
    this._tmpInterpPoint = new THREE.Vector3();
    this._tmpBoxSize = new THREE.Vector3();
    this._tmpBoxCenter = new THREE.Vector3();
    this._tmpSphereScale = new THREE.Vector3();
    this._tmpInstanceMatrix = new THREE.Matrix4();
    this._strokeBounds = new THREE.Box3();
    this._meshInverse = new THREE.Matrix4();
  }

  dispose() {
    this.detach();
    this.sceneRoot?.remove(this.overlay);
    this.disposeIdlePreviewResources();
    this.disposeDebugSphereResources();
  }

  attach({assetId, model, selections = []}) {
    this.detach();

    this.activeAssetId = assetId;
    this.activeModel = model;
    this.contentRoot = this.findContentRoot(model);
    this.buildMeshIndex();
    this.updateSculptBounds();
    // Restoring an asset is a read-only operation. In particular, do not
    // publish a partially-restored (or temporarily unmatched) mask while the
    // ModelViewer tree is being attached; that callback replaces the saved
    // asset record and can erase its edits during Next/Previous navigation.
    this.applySelections(selections, {emit: false});
    this.applyModelInteractionPolicy();
  }

  detach() {
    this.setDrawMode(false);
    this.clearSculptMesh();
    this.applyModelInteractionPolicy(true);

    this.activeAssetId = null;
    this.activeModel = null;
    this.contentRoot = null;
    this.meshes = [];
    this.meshMetaByNodePath.clear();
    this.meshByNodePath.clear();
    this.isPinching = false;
    this.activePinchSource = null;
    this.activePinchInputSource = null;
    this.implicitKeepAll = true;
    this.totalVertexCount = 0;
    this.selectedVertexCount = 0;
    this.strokeWorldPoints = [];
    this.filteredStrokePoint = null;
  }

  findContentRoot(model) {
    if (!model) return null;
    return (
      model.getObjectByName?.('ModelViewerVisual') ||
      model.children.find((child) => !child.userData?.isDerivedKeptOnly &&
        (child.type === 'Group' || child.type === 'Scene')) ||
      model
    );
  }

  buildMeshIndex() {
    this.meshes = [];
    this.meshMetaByNodePath.clear();
    this.meshByNodePath.clear();
    this.totalVertexCount = 0;

    if (!this.contentRoot) return;

    const counters = new Map();
    this.contentRoot.traverse((node) => {
      if (!node.isMesh || !node.geometry?.attributes?.position) return;
      // Kept-only render meshes are rebuilt from the saved mask and are not
      // editable source geometry. Indexing them here on reattach duplicates
      // vertices, assigns unstable node paths, and leaves brush metadata
      // pointing at geometry that rebuildKeptOnlyView later disposes.
      if (node.userData?.isDerivedKeptOnly || node.userData?.isModelViewerHelper) return;
      const positionAttr = node.geometry.attributes.position;
      const vertexCount = positionAttr.count;
      if (vertexCount <= 0) return;

      const nodePath = this.createNodePath(node, counters);
      const selectionMask = new Array(vertexCount).fill(false);
      const meta = {
        mesh: node,
        nodePath,
        positionAttr,
        vertexCount,
        selectionMask,
        selectedCount: 0,
      };

      this.meshes.push(node);
      this.meshMetaByNodePath.set(nodePath, meta);
      this.meshByNodePath.set(nodePath, node);
      node.userData.selectionNodePath = nodePath;
      this.totalVertexCount += vertexCount;
    });
    this.selectedVertexCount = this.totalVertexCount;
  }

  createNodePath(node, counters) {
    const pathParts = [];
    let current = node;
    while (current && current !== this.contentRoot) {
      const baseName = current.name?.trim() || current.type || 'node';
      const key = `${current.parent?.uuid || 'root'}:${baseName}`;
      const seen = counters.get(key) || 0;
      counters.set(key, seen + 1);
      pathParts.push(`${baseName}_${seen}`);
      current = current.parent;
    }
    return `/${pathParts.reverse().join('/')}`;
  }

  updateSculptBounds() {
    if (!this.contentRoot) {
      this.sculptBounds.makeEmpty();
      return;
    }

    this.sculptBounds.setFromObject(this.contentRoot);
    if (this.sculptBounds.isEmpty()) {
      return;
    }

    this.sculptBounds.getSize(this._tmpBoxSize);
    this.sculptBounds.getCenter(this._tmpBoxCenter);
    const cubeSize = Math.max(this._tmpBoxSize.x, this._tmpBoxSize.y, this._tmpBoxSize.z) +
      this.visualBrushRadius * 4;
    this.sculptBoundsCenter.copy(this._tmpBoxCenter);
    this.sculptBoundsMin.copy(this.sculptBoundsCenter).addScalar(-cubeSize / 2);
    this.sculptBoundsSize = Math.max(cubeSize, 0.001);
  }

  setDrawMode(enabled) {
    const wasDrawing = this.isDrawMode;
    this.isDrawMode = enabled && !!this.activeModel && this.meshes.length > 0;
    if (this.isDrawMode) {
      if (!wasDrawing) this.updateSculptBounds();
      this.ensureSculptMesh();
    } else {
      this.cancelStroke();
      this.hideIdlePreviewSpheres();
    }
    this.applyModelInteractionPolicy();
  }

  getDrawMode() {
    return this.isDrawMode;
  }

  hasTarget() {
    return !!this.activeModel && this.meshes.length > 0;
  }

  getSelectionCount() {
    return this.selectedVertexCount;
  }

  getPaintMode() {
    return this.paintMode;
  }

  setPaintMode(mode) {
    const nextMode = mode === 'keep' ? 'keep' : 'discard';
    if (this.paintMode === nextMode) return;
    if (this.isPinching) this.cancelStroke();
    this.paintMode = nextMode;
    this.updateSculptMaterial();
  }

  getBrushRadius() {
    return this.selectionBrushRadius;
  }

  setBrushRadius(radius) {
    const nextRadius = THREE.MathUtils.clamp(radius, MIN_BRUSH_RADIUS, MAX_BRUSH_RADIUS);
    if (nextRadius === this.selectionBrushRadius) return nextRadius;
    if (this.isPinching) this.cancelStroke();
    this.selectionBrushRadius = nextRadius;
    this.visualBrushRadius = nextRadius;
    if (!USE_DEBUG_SPHERE_BRUSH && this.activeModel) {
      this.updateSculptBounds();
    }
    if (this.sculptMesh && USE_DEBUG_SPHERE_BRUSH && this.strokeWorldPoints.length) {
      this.refreshDebugSphereInstances();
    } else if (!USE_DEBUG_SPHERE_BRUSH && this.sculptMesh) {
      this.rebuildSculptMesh();
    }
    this.updateIdlePreviewSphereScale();
    return nextRadius;
  }

  clearSelection() {
    this.cancelStroke();
    const delta = this.segmentationHistory && this.activeAssetId
      ? new SegmentationDeltaBuilder(true) : null;
    let changed = false;
    for (const meta of this.meshMetaByNodePath.values()) {
      if (!this.implicitKeepAll) {
        delta?.beginNode(meta.nodePath, meta.vertexCount);
        for (let i = 0; i < meta.vertexCount; i++) {
          if (!meta.selectionMask[i]) {
            delta?.addVertex(i);
            changed = true;
          }
        }
      }
      meta.selectionMask.fill(false);
      meta.selectedCount = 0;
    }
    this.implicitKeepAll = true;
    this.selectedVertexCount = this.totalVertexCount;
    this.clearSculptMesh();
    if (changed) {
      if (delta) this.segmentationHistory.record(this.activeAssetId, delta.finish());
      this.emitSelectionChanged();
    }
    return changed;
  }

  /** Apply a committed stroke or reset to the active source masks. */
  moveSegmentationHistory(direction) {
    if (!this.segmentationHistory || !this.activeAssetId || this.isPinching ||
        (direction !== 'undo' && direction !== 'redo')) return false;
    const moved = this.segmentationHistory[direction](this.activeAssetId, (delta, operation) => {
      // The implicit keep-all state has no materialized membership bits.
      this.ensureExplicitKeepMask();
      const changes = delta.apply(operation, (path) =>
        this.meshMetaByNodePath.get(path)?.selectionMask);
      for (const {path, countChange} of changes) {
        this.meshMetaByNodePath.get(path).selectedCount += countChange;
      }
      this.finalizeSelectionCounts();
    });
    if (moved) {
      this.emitSelectionChanged();
    }
    return moved;
  }

  finalizeSelectionCounts() {
    this.selectedVertexCount = [...this.meshMetaByNodePath.values()].reduce(
      (sum, meta) => sum + meta.selectedCount, 0
    );
    if (this.selectedVertexCount >= this.totalVertexCount) {
      this.implicitKeepAll = true;
      for (const meta of this.meshMetaByNodePath.values()) {
        meta.selectionMask.fill(false);
        meta.selectedCount = 0;
      }
    }
  }

  applySelections(selections = [], {emit = true} = {}) {
    for (const meta of this.meshMetaByNodePath.values()) {
      meta.selectionMask.fill(false);
      meta.selectedCount = 0;
    }

    if (!selections.length) {
      this.implicitKeepAll = true;
      this.selectedVertexCount = this.totalVertexCount;
      if (emit) this.emitSelectionChanged();
      return;
    }

    this.implicitKeepAll = false;
    for (const selection of selections) {
      const meta = this.meshMetaByNodePath.get(selection.nodePath);
      if (!meta) continue;
      for (const index of selection.vertexIndices || []) {
        if (index < 0 || index >= meta.vertexCount) continue;
        if (!meta.selectionMask[index]) {
          meta.selectionMask[index] = true;
          meta.selectedCount += 1;
        }
      }
    }

    this.finalizeSelectionCounts();
    if (emit) this.emitSelectionChanged();
  }

  ensureExplicitKeepMask() {
    if (!this.implicitKeepAll) {
      return;
    }
    for (const meta of this.meshMetaByNodePath.values()) {
      meta.selectionMask.fill(true);
      meta.selectedCount = meta.vertexCount;
    }
    this.implicitKeepAll = false;
    this.selectedVertexCount = this.totalVertexCount;
  }

  exportSelections() {
    if (this.implicitKeepAll || this.selectedVertexCount >= this.totalVertexCount) {
      return [];
    }

    const selections = [];
    for (const meta of this.meshMetaByNodePath.values()) {
      // [] means implicit keep-all. One empty node record represents keep-none.
      if (!meta.selectedCount && (this.selectedVertexCount || selections.length)) continue;
      const vertexIndices = [];
      for (let i = 0; i < meta.selectionMask.length; i++) {
        if (meta.selectionMask[i]) {
          vertexIndices.push(i);
        }
      }
      selections.push({
        nodePath: meta.nodePath,
        vertexIndices,
        proximity: this.proximity,
      });
    }
    return selections;
  }

  emitSelectionChanged() {
    this.onSelectionChanged({
      assetId: this.activeAssetId,
      selections: this.exportSelections(),
      selectedVertexCount: this.selectedVertexCount,
    });
  }

  applyModelInteractionPolicy(_forceEnable = false) {
    if (!this.activeModel) return;
    this.activeModel.draggable = false;
    this.activeModel.rotatable = false;
    this.activeModel.scalable = false;

    this.activeModel.traverse((node) => {
      if (node === this.overlay) return;
      node.ignoreReticleRaycast = true;
    });
  }

  disableReticleRaycast(target) {
    if (!target) return target;
    target.ignoreReticleRaycast = true;
    target.raycast = NO_RAYCAST;
    return target;
  }

  getStrokeSpeed(distance, deltaTimeMs) {
    const safeDtSeconds = Math.max(deltaTimeMs, 1) / 1000;
    return distance / safeDtSeconds;
  }

  getAdaptiveSpacing({radius, speed, slowFactor, fastFactor, turnAngle = 0, minimum = 0}) {
    const speedT = THREE.MathUtils.clamp(speed / STROKE_SPEED_REFERENCE, 0, 1);
    const baseSpacing = THREE.MathUtils.lerp(radius * slowFactor, radius * fastFactor, speedT);
    const turnT = THREE.MathUtils.clamp(turnAngle / STROKE_TURN_MAX_ANGLE, 0, 1);
    const turnMultiplier = THREE.MathUtils.lerp(1, 0.5, turnT);
    return Math.max(baseSpacing * turnMultiplier, minimum);
  }

  getSelectionPointSpacing(speed = 0, turnAngle = 0) {
    return this.getAdaptiveSpacing({
      radius: this.selectionBrushRadius,
      speed,
      turnAngle,
      slowFactor: 0.14,
      fastFactor: 0.34,
      minimum: this.sampleStepDistance * 0.18,
    });
  }

  getStrokeTurnAngle(nextPoint) {
    if (this.strokeWorldPoints.length < 2) return 0;
    const prevPoint = this.strokeWorldPoints[this.strokeWorldPoints.length - 1];
    const prevPrevPoint = this.strokeWorldPoints[this.strokeWorldPoints.length - 2];
    const v1 = prevPoint.clone().sub(prevPrevPoint);
    const v2 = nextPoint.clone().sub(prevPoint);
    if (v1.lengthSq() < 1e-8 || v2.lengthSq() < 1e-8) return 0;
    return v1.angleTo(v2);
  }

  filterStrokePoint(worldPoint, deltaTimeMs) {
    if (!this.filteredStrokePoint) {
      this.filteredStrokePoint = worldPoint.clone();
      return this.filteredStrokePoint.clone();
    }

    const distance = this.filteredStrokePoint.distanceTo(worldPoint);
    const speed = this.getStrokeSpeed(distance, deltaTimeMs);
    const speedT = THREE.MathUtils.clamp(speed / STROKE_SPEED_REFERENCE, 0, 1);
    const alpha = THREE.MathUtils.lerp(STROKE_FILTER_MIN_ALPHA, STROKE_FILTER_MAX_ALPHA, speedT);
    this.filteredStrokePoint.lerp(worldPoint, alpha);
    return this.filteredStrokePoint.clone();
  }

  ensureSculptMesh() {
    if (this.sculptMesh || !this.hasTarget()) {
      return;
    }

    if (USE_DEBUG_SPHERE_BRUSH) {
      this.ensureDebugSphereResources();
      this.sculptSphereCapacity = Math.max(
        this.sculptSphereCapacity || 0,
        DEBUG_SPHERE_INITIAL_CAPACITY
      );
      this.sculptMesh = this.createDebugSphereMesh(this.sculptSphereCapacity);
      this.disableReticleRaycast(this.sculptMesh);
      this.overlay.add(this.sculptMesh);
      return;
    }

    const material = new THREE.MeshStandardMaterial({
      color: this.paintMode === 'keep' ? 0x22c55e : 0xef4444,
      transparent: true,
      opacity: 0.58,
      roughness: 0.35,
      metalness: 0.05,
      depthWrite: false,
    });
    this.sculptMesh = new MarchingCubes(
      SCULPT_RESOLUTION,
      material,
      false,
      false,
      SCULPT_MAX_POLYGONS
    );
    this.sculptMesh.isolation = 40;
    this.sculptMesh.position.copy(this.sculptBoundsCenter);
    this.sculptMesh.scale.setScalar(this.sculptBoundsSize / 2);
    this.overlay.add(this.sculptMesh);
  }

  updateSculptMaterial() {
    const color = this.paintMode === 'keep' ? 0x22c55e : 0xef4444;
    // The idle brush preview has a separate material from the active stroke.
    // Keep both in sync when the user switches between Keep and Drop.
    this.idlePreviewMaterial?.color?.set(color);
    if (USE_DEBUG_SPHERE_BRUSH && this.sculptSphereMaterial) {
      // Replace the active brush material on mode changes. Updating the color
      // in place can leave an already-created instanced stroke using the color
      // from the mode that created its material.
      const previousMaterial = this.sculptSphereMaterial;
      const nextMaterial = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: previousMaterial.opacity,
        depthWrite: false,
      });
      this.sculptSphereMaterial = nextMaterial;
      if (this.sculptMesh) {
        this.sculptMesh.material = nextMaterial;
      }
      previousMaterial.dispose();
      return;
    }
    if (!this.sculptMesh) {
      return;
    }
    this.sculptMesh.material.color.set(color);
  }

  ensureDebugSphereResources() {
    if (!USE_DEBUG_SPHERE_BRUSH) {
      return;
    }

    if (!this.sculptSphereGeometry) {
      this.sculptSphereGeometry = new THREE.SphereGeometry(
        1,
        DEBUG_SPHERE_WIDTH_SEGMENTS,
        DEBUG_SPHERE_HEIGHT_SEGMENTS
      );
    }

    if (!this.sculptSphereMaterial) {
      this.sculptSphereMaterial = new THREE.MeshBasicMaterial({
        color: this.paintMode === 'keep' ? 0x22c55e : 0xef4444,
        transparent: true,
        opacity: ACTIVE_BRUSH_OPACITY,
        depthWrite: false,
      });
    }
  }

  createDebugSphereMesh(capacity) {
    const mesh = new THREE.InstancedMesh(
      this.sculptSphereGeometry,
      this.sculptSphereMaterial,
      capacity
    );
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    return mesh;
  }

  ensureDebugSphereCapacity(requiredCount) {
    if (!USE_DEBUG_SPHERE_BRUSH) {
      return;
    }

    this.ensureDebugSphereResources();
    if (!this.sculptMesh) {
      return;
    }

    if (requiredCount <= this.sculptSphereCapacity) {
      return;
    }

    const nextCapacity = Math.max(
      requiredCount,
      Math.max(this.sculptSphereCapacity * 2, DEBUG_SPHERE_INITIAL_CAPACITY)
    );
    const nextMesh = this.createDebugSphereMesh(nextCapacity);
    this.overlay.remove(this.sculptMesh);
    this.sculptMesh.dispose();
    this.sculptMesh = nextMesh;
    this.disableReticleRaycast(this.sculptMesh);
    this.sculptSphereCapacity = nextCapacity;
    this.overlay.add(this.sculptMesh);
    this.refreshDebugSphereInstances();
  }

  refreshDebugSphereInstances() {
    if (!USE_DEBUG_SPHERE_BRUSH || !this.sculptMesh) {
      return;
    }

    this.ensureDebugSphereCapacity(this.strokeWorldPoints.length);
    const radius = Math.max(this.visualBrushRadius, 0.01);
    this._tmpSphereScale.setScalar(radius);

    let count = 0;
    for (const point of this.strokeWorldPoints) {
      this._tmpInstanceMatrix.compose(
        point,
        IDENTITY_QUATERNION,
        this._tmpSphereScale
      );
      this.sculptMesh.setMatrixAt(count, this._tmpInstanceMatrix);
      count += 1;
    }

    this.sculptMesh.count = count;
    this.sculptMesh.instanceMatrix.needsUpdate = true;
  }

  appendDebugSphereInstance(point) {
    if (!USE_DEBUG_SPHERE_BRUSH) {
      return;
    }

    if (!this.sculptMesh) {
      this.ensureSculptMesh();
    }
    if (!this.sculptMesh) {
      return;
    }

    const nextCount = this.strokeWorldPoints.length;
    this.ensureDebugSphereCapacity(nextCount);

    const radius = Math.max(this.visualBrushRadius, 0.01);
    this._tmpSphereScale.setScalar(radius);
    this._tmpInstanceMatrix.compose(
      point,
      IDENTITY_QUATERNION,
      this._tmpSphereScale
    );
    this.sculptMesh.setMatrixAt(nextCount - 1, this._tmpInstanceMatrix);
    this.sculptMesh.count = nextCount;
    this.sculptMesh.instanceMatrix.needsUpdate = true;
  }

  disposeDebugSphereResources() {
    this.sculptSphereGeometry?.dispose?.();
    this.sculptSphereMaterial?.dispose?.();
    this.sculptSphereGeometry = null;
    this.sculptSphereMaterial = null;
    this.sculptSphereCapacity = 0;
  }

  clearSculptMesh() {
    this.strokeWorldPoints = [];
    if (!this.sculptMesh) {
      return;
    }
    this.overlay.remove(this.sculptMesh);
    if (USE_DEBUG_SPHERE_BRUSH) {
      this.sculptMesh.count = 0;
      this.sculptMesh.dispose();
    } else {
      this.sculptMesh.material?.dispose?.();
      this.sculptMesh.geometry?.dispose?.();
    }
    this.sculptMesh = null;
  }

  rebuildSculptMesh() {
    if (!this.sculptMesh || !this.strokeWorldPoints.length) {
      return;
    }

    if (USE_DEBUG_SPHERE_BRUSH) {
      this.refreshDebugSphereInstances();
      return;
    }

    this.sculptMesh.reset();
    const normalizedRadius = Math.min(
      Math.max(this.visualBrushRadius / this.sculptBoundsSize, 0.02),
      0.28
    );
    const strength = SCULPT_SUBTRACT * normalizedRadius * normalizedRadius;
    for (const point of this.strokeWorldPoints) {
      const x = THREE.MathUtils.clamp(
        0.5 + (point.x - this.sculptBoundsCenter.x) / this.sculptBoundsSize,
        0.02,
        0.98
      );
      const y = THREE.MathUtils.clamp(
        0.5 + (point.y - this.sculptBoundsCenter.y) / this.sculptBoundsSize,
        0.02,
        0.98
      );
      const z = THREE.MathUtils.clamp(
        0.5 + (point.z - this.sculptBoundsCenter.z) / this.sculptBoundsSize,
        0.02,
        0.98
      );
      this.sculptMesh.addBall(x, y, z, strength, SCULPT_SUBTRACT);
    }
    this.sculptMesh.update();
  }

  appendStrokePoint(worldPoint, deltaTimeMs = this.stampIntervalMs) {
    const filteredPoint = this.filterStrokePoint(worldPoint, deltaTimeMs);
    if (!this.strokeWorldPoints.length) {
      const point = filteredPoint.clone();
      this.strokeWorldPoints.push(point);
      if (USE_DEBUG_SPHERE_BRUSH) {
        this.appendDebugSphereInstance(point);
      } else {
        this.rebuildSculptMesh();
      }
      return;
    }

    const lastPoint = this.strokeWorldPoints[this.strokeWorldPoints.length - 1];
    const distance = lastPoint.distanceTo(filteredPoint);
    if (distance < MIN_STROKE_POINT_DISTANCE) return;

    const speed = this.getStrokeSpeed(distance, deltaTimeMs);
    const turnAngle = this.getStrokeTurnAngle(filteredPoint);
    const spacing = this.getSelectionPointSpacing(speed, turnAngle);
    const steps = Math.max(1, Math.ceil(distance / spacing));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      this._tmpInterpPoint.copy(lastPoint).lerp(filteredPoint, t);
      const point = this._tmpInterpPoint.clone();
      this.strokeWorldPoints.push(point);
      if (USE_DEBUG_SPHERE_BRUSH) {
        this.appendDebugSphereInstance(point);
      }
    }
    if (!USE_DEBUG_SPHERE_BRUSH) {
      this.rebuildSculptMesh();
    }
  }

  applyStrokeToSelection(delta = null) {
    if (!this.strokeWorldPoints.length) {
      return false;
    }

    if (this.paintMode === 'keep' && this.implicitKeepAll) return false;
    if (this.paintMode === 'discard') {
      this.ensureExplicitKeepMask();
    }

    let changed = 0;
    const radius = this.selectionBrushRadius;
    const radiusSq = radius * radius;
    const runs = this.strokeWorldPoints.length > 32
      ? buildStrokeBounds(this.strokeWorldPoints, radius) : null;
    const vertex = this._tmpLocalPoint;
    for (const meta of this.meshMetaByNodePath.values()) {
      const mesh = meta.mesh;
      mesh.updateWorldMatrix(true, false);
      const determinant = mesh.matrixWorld.determinant();
      if (!Number.isFinite(determinant) || determinant === 0) continue;
      delta?.beginNode(meta.nodePath, meta.vertexCount);
      const inverse = this._meshInverse.copy(mesh.matrixWorld).invert();
      const bounds = this._strokeBounds.makeEmpty();
      for (const point of this.strokeWorldPoints) {
        bounds.expandByPoint(vertex.copy(point).applyMatrix4(inverse));
      }
      // Bound the world-space sphere in mesh space, including any nonuniform
      // scale or shear inherited from parents. Test surviving vertices in world space.
      const m = inverse.elements;
      this._tmpBoxSize.set(
        radius * Math.hypot(m[0], m[4], m[8]),
        radius * Math.hypot(m[1], m[5], m[9]),
        radius * Math.hypot(m[2], m[6], m[10])
      );
      bounds.expandByVector(this._tmpBoxSize);
      const position = meta.positionAttr;
      const packed = position.itemSize === 3 && !position.isInterleavedBufferAttribute &&
        !position.normalized ? position.array : null;

      for (let i = 0; i < meta.vertexCount; i++) {
        if (packed) vertex.fromArray(packed, i * 3);
        else vertex.fromBufferAttribute(position, i);
        if (!bounds.containsPoint(vertex)) continue;
        vertex.applyMatrix4(mesh.matrixWorld);
        if (!touchesStroke(vertex, this.strokeWorldPoints, radiusSq, runs)) continue;

        if (this.paintMode === 'keep') {
          if (!this.implicitKeepAll && !meta.selectionMask[i]) {
            meta.selectionMask[i] = true;
            meta.selectedCount += 1;
            delta?.addVertex(i);
            changed += 1;
          }
        } else if (meta.selectionMask[i]) {
          meta.selectionMask[i] = false;
          meta.selectedCount -= 1;
          delta?.addVertex(i);
          changed += 1;
        }
      }
    }

    if (!this.implicitKeepAll) this.finalizeSelectionCounts();

    return changed > 0;
  }

  resolveWorldPointFromSource(source) {
    if (!this.isSourceTracked(source) || !this.meshes.length) return null;
    if (xb.core?.renderer?.xr?.isPresenting) {
      return this.readXrBrushPoint(source);
    }

    this._tmpRotation.identity().extractRotation(source.matrixWorld);
    this._tmpRayDirection.set(0, 0, -1).applyMatrix4(this._tmpRotation).normalize();
    source.getWorldPosition(this._tmpRayOrigin);
    this.raycaster.ray.origin.copy(this._tmpRayOrigin);
    this.raycaster.ray.direction.copy(this._tmpRayDirection);

    const intersections = this.raycaster.intersectObjects(this.meshes, false);
    if (!intersections.length) return null;
    return intersections[0].point;
  }

  isSourceTracked(source) {
    return !!source && source.visible !== false && source.userData?.connected !== false;
  }

  readXrBrushPoint(source) {
    const point = source.inputSource?.hand
      ? this.getHandBrushPoint(source, this._tmpWorldPoint)
      : source.getWorldPosition(this._tmpWorldPoint);
    return point && Number.isFinite(point.x) && Number.isFinite(point.y) &&
      Number.isFinite(point.z) ? point : null;
  }

  updateOverlayTransform() {
    // Brush samples and sphere radii are in world space.
    this.sceneRoot.updateWorldMatrix(true, false);
    this.overlay.matrix.copy(this.sceneRoot.matrixWorld).invert();
    this.overlay.matrixWorldNeedsUpdate = true;
  }

  getIdlePreviewSources() {
    if (this.idlePreviewSource) {
      return [this.idlePreviewSource];
    }
    if (xb.core.renderer?.xr?.isPresenting) {
      return (xb.core?.input?.controllers || []).filter(
        (controller) => controller?.userData?.id === 0 || controller?.userData?.id === 1
      );
    }
    return xb.core?.input?.mouseController ? [xb.core.input.mouseController] : [];
  }

  setBrushVisualIdle(isIdle) {
    if (USE_DEBUG_SPHERE_BRUSH) {
      if (this.sculptSphereMaterial) {
        this.sculptSphereMaterial.opacity = isIdle ? IDLE_BRUSH_OPACITY : ACTIVE_BRUSH_OPACITY;
      }
      return;
    }
    if (this.sculptMesh?.material) {
      this.sculptMesh.material.opacity = isIdle ? 0.22 : 0.58;
    }
  }

  ensureIdlePreviewResources() {
    this.idlePreviewMeshes ||= [];
    this.idlePreviewLastPositions ||= [];
    if (!this.idlePreviewGroup) {
      this.idlePreviewGroup = new THREE.Group();
      this.idlePreviewGroup.ignoreReticleRaycast = true;
      this.overlay.add(this.idlePreviewGroup);
    }
    if (this.idlePreviewMeshes.length) {
      return;
    }

    this.idlePreviewGeometry = this.sculptSphereGeometry || new THREE.SphereGeometry(
      1,
      DEBUG_SPHERE_WIDTH_SEGMENTS,
      DEBUG_SPHERE_HEIGHT_SEGMENTS
    );

    this.idlePreviewMaterial = new THREE.MeshBasicMaterial({
      color: this.paintMode === 'keep' ? 0x22c55e : 0xef4444,
      transparent: true,
      opacity: IDLE_BRUSH_OPACITY,
      depthWrite: false,
    });

    for (let i = 0; i < MAX_IDLE_PREVIEW_SPHERES; i++) {
      const mesh = new THREE.Mesh(this.idlePreviewGeometry, this.idlePreviewMaterial);
      mesh.visible = false;
      this.disableReticleRaycast(mesh);
      this.idlePreviewGroup.add(mesh);
      this.idlePreviewMeshes.push(mesh);
      this.idlePreviewLastPositions.push(new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN));
    }
  }

  updateIdlePreviewSphereScale() {
    if (!this.idlePreviewMeshes?.length) {
      return;
    }
    const radius = Math.max(this.visualBrushRadius, 0.01);
    for (const mesh of this.idlePreviewMeshes) {
      mesh.scale.setScalar(radius);
    }
  }

  hideIdlePreviewSpheres() {
    if (!Array.isArray(this.idlePreviewMeshes)) {
      this.idlePreviewMeshes = [];
      return;
    }
    for (const mesh of this.idlePreviewMeshes) {
      mesh.visible = false;
    }
  }

  disposeIdlePreviewResources() {
    if (!Array.isArray(this.idlePreviewMeshes)) {
      this.idlePreviewMeshes = [];
      this.idlePreviewLastPositions = [];
      return;
    }
    for (const mesh of this.idlePreviewMeshes) {
      this.idlePreviewGroup.remove(mesh);
    }
    this.idlePreviewMeshes = [];
    this.idlePreviewLastPositions = [];
    this.idlePreviewMaterial?.dispose?.();
    this.idlePreviewMaterial = null;
    if (this.idlePreviewGeometry && this.idlePreviewGeometry !== this.sculptSphereGeometry) {
      this.idlePreviewGeometry.dispose?.();
    }
    this.idlePreviewGeometry = null;
  }

  updateIdlePreview() {
    if (!this.isDrawMode || this.isPinching || !this.meshes.length) {
      this.hideIdlePreviewSpheres();
      return;
    }

    const points = [];
    for (const source of this.getIdlePreviewSources()) {
      const point = this.resolveWorldPointFromSource(source);
      if (point) points.push(point.clone());
      if (points.length === MAX_IDLE_PREVIEW_SPHERES) break;
    }

    if (!points.length) {
      this.hideIdlePreviewSpheres();
      return;
    }

    this.ensureIdlePreviewResources();
    this.updateIdlePreviewSphereScale();

    for (let i = 0; i < this.idlePreviewMeshes.length; i++) {
      const mesh = this.idlePreviewMeshes[i];
      const point = points[i];
      if (!point) {
        mesh.visible = false;
        continue;
      }

      const lastPoint = this.idlePreviewLastPositions[i];
      if (Number.isNaN(lastPoint.x) || lastPoint.distanceToSquared(point) > IDLE_PREVIEW_POSITION_EPSILON * IDLE_PREVIEW_POSITION_EPSILON) {
        mesh.position.copy(point);
        lastPoint.copy(point);
      }
      mesh.visible = true;
    }
  }

  sampleDrawFromSource(source, force = false) {
    if (!source || !this.isDrawMode || !this.meshes.length) return;
    const xr = xb.core?.renderer?.xr?.isPresenting;
    const xrPoint = xr ? this.readXrBrushPoint(source) : null;
    if (xr && !xrPoint) {
      this.cancelStroke();
      return;
    }
    const now = performance.now();
    if (!force && now - this.lastStampTimeMs < this.stampIntervalMs) return;
    const worldPoint = xr ? xrPoint : this.resolveWorldPointFromSource(source);
    if (!worldPoint) return;

    this.hideIdlePreviewSpheres();
    this.setBrushVisualIdle(false);
    const deltaTimeMs = force ? this.stampIntervalMs : Math.max(now - this.lastStampTimeMs, 1);
    this.appendStrokePoint(worldPoint, deltaTimeMs);
    this.lastStampTimeMs = now;
  }

  onSelectStart(event) {
    const source = event.source.controller;
    if (!this.isDrawMode || this.isPinching || !this.isSourceTracked(source)) return;
    this.updateOverlayTransform();
    this.isPinching = true;
    this.activePinchSource = source;
    this.activePinchInputSource = source.inputSource;
    this.strokeWorldPoints = [];
    this.filteredStrokePoint = null;
    this.ensureSculptMesh();
    this.sampleDrawFromSource(this.activePinchSource, true);
  }

  onSelecting(event) {
    if (!this.isDrawMode || !this.isPinching ||
      event.source.controller !== this.activePinchSource) return;
    if (!this.isStrokeSourceAvailable()) {
      this.cancelStroke();
      return;
    }
    this.sampleDrawFromSource(this.activePinchSource);
  }

  isStrokeSourceAvailable() {
    const source = this.activePinchSource;
    return this.isSourceTracked(source) && source.inputSource === this.activePinchInputSource;
  }

  onSelectEnd(event) {
    if (!this.isDrawMode || !this.isPinching) return;
    if (event.source.controller === this.activePinchSource) {
      if (event.reason !== 'released' || !this.isStrokeSourceAvailable() ||
          (xb.core?.renderer?.xr?.isPresenting && !this.readXrBrushPoint(this.activePinchSource))) {
        this.cancelStroke();
        return;
      }

      this.isPinching = false;
      this.activePinchSource = null;
      this.activePinchInputSource = null;
      this.filteredStrokePoint = null;

      const delta = this.segmentationHistory && this.activeAssetId
        ? new SegmentationDeltaBuilder(this.paintMode === 'keep') : null;
      const didChange = this.applyStrokeToSelection(delta);
      if (didChange && delta) this.segmentationHistory.record(this.activeAssetId, delta.finish());
      this.clearSculptMesh();

      this.onStatus(
        this.paintMode === 'keep'
          ? `Keep stroke applied. ${this.selectedVertexCount} vertices currently kept.`
          : `Discard stroke applied. ${this.selectedVertexCount} vertices currently kept.`
      );
      if (didChange) {
        this.emitSelectionChanged();
      }
    }
  }

  cancelStroke() {
    this.isPinching = false;
    this.activePinchSource = null;
    this.activePinchInputSource = null;
    this.filteredStrokePoint = null;
    this.clearSculptMesh();
  }

  update() {
    if (!this.isDrawMode) return;
    this.updateOverlayTransform();
    if (this.isPinching && this.activePinchSource) {
      const source = this.activePinchSource;
      if (!this.isStrokeSourceAvailable()) {
        this.cancelStroke();
      } else if (source.userData?.selected !== false) {
        this.sampleDrawFromSource(source);
      }
      return;
    }
    this.updateIdlePreview();
  }
}







