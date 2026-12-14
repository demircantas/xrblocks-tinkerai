import * as THREE from 'three';
import * as xb from 'xrblocks';
import {MarchingCubes} from 'three/addons/objects/MarchingCubes.js';

const DEFAULT_PROXIMITY = 0.03;
const DEFAULT_SELECTION_BRUSH_RADIUS = 0.08;
const DEFAULT_VISUAL_BRUSH_RADIUS = 0.08;
const DEFAULT_STAMP_INTERVAL_MS = 12;
const DEFAULT_SAMPLE_STEP_DISTANCE = 0.015;
const MIN_BRUSH_RADIUS = 0.01;
const MAX_BRUSH_RADIUS = 0.1;
const IDLE_BRUSH_OPACITY = 0.16;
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

export class MeshSelectionController {
  constructor({
    sceneRoot,
    onSelectionChanged = () => {},
    onStatus = () => {},
  }) {
    this.sceneRoot = sceneRoot;
    this.onSelectionChanged = onSelectionChanged;
    this.onStatus = onStatus;

    this.overlay = new THREE.Group();
    this.overlay.ignoreReticleRaycast = true;
    this.sceneRoot.add(this.overlay);

    this.raycaster = new THREE.Raycaster();
    this.selectionBrushRadius = DEFAULT_SELECTION_BRUSH_RADIUS;
    this.visualBrushRadius = DEFAULT_VISUAL_BRUSH_RADIUS;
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
    this.previewVisible = false;
    this.selectionPreviewObjects = new Set();
    this.selectionDirty = false;
    this.implicitKeepAll = true;
    this.totalVertexCount = 0;
    this.selectedVertexCount = 0;
    this.strokeWorldPoints = [];
    this.visualStrokePoints = [];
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
    this._tmpScale = new THREE.Vector3();
    this._tmpWorldPoint = new THREE.Vector3();
    this._tmpLocalPoint = new THREE.Vector3();
    this._tmpRayDirection = new THREE.Vector3();
    this._tmpRayOrigin = new THREE.Vector3();
    this._tmpInterpPoint = new THREE.Vector3();
    this._tmpBoxSize = new THREE.Vector3();
    this._tmpBoxCenter = new THREE.Vector3();
    this._tmpSphereScale = new THREE.Vector3();
    this._tmpInstanceMatrix = new THREE.Matrix4();
  }

  dispose() {
    this.detach();
    this.sceneRoot?.remove(this.overlay);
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
    this.clearSelectionPreview();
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
    this.previewVisible = false;
    this.selectionDirty = false;
    this.implicitKeepAll = true;
    this.totalVertexCount = 0;
    this.selectedVertexCount = 0;
    this.strokeWorldPoints = [];
    this.visualStrokePoints = [];
    this.filteredStrokePoint = null;
  }

  findContentRoot(model) {
    if (!model) return null;
    return (
      model.getObjectByName?.('ModelViewerVisual') ||
      model.children.find((child) => child.type === 'Group' || child.type === 'Scene') ||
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
    this.isDrawMode = enabled && !!this.activeModel && this.meshes.length > 0;
    if (this.isDrawMode) {
      this.ensureSculptMesh();
    } else {
      this.isPinching = false;
      this.activePinchSource = null;
      this.strokeWorldPoints = [];
      this.filteredStrokePoint = null;
      this.clearSculptMesh();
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
    this.paintMode = mode === 'keep' ? 'keep' : 'discard';
    this.updateSculptMaterial();
  }

  getBrushRadius() {
    return this.selectionBrushRadius;
  }

  setBrushRadius(radius) {
    const nextRadius = THREE.MathUtils.clamp(radius, MIN_BRUSH_RADIUS, MAX_BRUSH_RADIUS);
    this.selectionBrushRadius = nextRadius;
    this.visualBrushRadius = nextRadius;
    if (this.activeModel) {
      this.updateSculptBounds();
    }
    if (this.sculptMesh && USE_DEBUG_SPHERE_BRUSH) {
      this.refreshDebugSphereInstances();
    } else if (this.sculptMesh) {
      this.rebuildSculptMesh();
    }
    this.updateIdlePreviewSphereScale();
    return nextRadius;
  }

  clearSelection() {
    for (const meta of this.meshMetaByNodePath.values()) {
      meta.selectionMask.fill(false);
      meta.selectedCount = 0;
    }
    this.implicitKeepAll = true;
    this.selectedVertexCount = this.totalVertexCount;
    this.clearSelectionPreview();
    this.clearSculptMesh();
    this.previewVisible = false;
    this.selectionDirty = false;
    this.emitSelectionChanged();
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

    this.selectedVertexCount = [...this.meshMetaByNodePath.values()].reduce(
      (sum, meta) => sum + meta.selectedCount,
      0
    );
    if (this.selectedVertexCount >= this.totalVertexCount) {
      this.implicitKeepAll = true;
    }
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
      if (!meta.selectedCount) continue;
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
      if (node === this.overlay || node.userData?.isSelectionPreview) return;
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

  getVisualPointSpacing(speed = 0, turnAngle = 0) {
    return this.getAdaptiveSpacing({
      radius: this.visualBrushRadius,
      speed,
      turnAngle,
      slowFactor: 0.06,
      fastFactor: 0.22,
      minimum: this.sampleStepDistance * 0.08,
    });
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

  appendVisualStrokePoint(point, speed = 0, turnAngle = 0) {
    const spacing = this.getVisualPointSpacing(speed, turnAngle);
    const lastPoint = this.visualStrokePoints[this.visualStrokePoints.length - 1];
    if (lastPoint && lastPoint.distanceToSquared(point) < spacing * spacing) {
      return;
    }

    const visualPoint = point.clone();
    this.visualStrokePoints.push(visualPoint);
    if (USE_DEBUG_SPHERE_BRUSH) {
      this.appendDebugSphereInstance(visualPoint);
    }
  }

  clearSelectionPreview() {
    for (const preview of this.selectionPreviewObjects) {
      preview.parent?.remove(preview);
      preview.geometry?.dispose?.();
      preview.material?.dispose?.();
    }
    this.selectionPreviewObjects.clear();
  }

  renderSelectionPreview() {
    this.clearSelectionPreview();
    this.activeModel?.updateWorldMatrix(true, true);

    let totalPreviewed = 0;
    for (const meta of this.meshMetaByNodePath.values()) {
      const showAll = this.implicitKeepAll;
      if (!showAll && !meta.selectedCount) continue;
      const selectedLocal = [];
      const pos = meta.positionAttr.array;
      const stride = meta.positionAttr.itemSize || 3;
      for (let i = 0; i < meta.vertexCount; i++) {
        if (!showAll && !meta.selectionMask[i]) continue;
        const base = i * stride;
        this._tmpLocalPoint.set(pos[base], pos[base + 1], pos[base + 2]);
        meta.mesh.localToWorld(this._tmpLocalPoint);
        this.activeModel.worldToLocal(this._tmpLocalPoint);
        selectedLocal.push(
          this._tmpLocalPoint.x,
          this._tmpLocalPoint.y,
          this._tmpLocalPoint.z
        );
      }
      if (!selectedLocal.length) continue;

      const previewGeom = new THREE.BufferGeometry();
      previewGeom.setAttribute(
        'position',
        new THREE.Float32BufferAttribute(selectedLocal, 3)
      );
      const previewMat = new THREE.PointsMaterial({
        color: 0x22c55e,
        size: 0.01,
        sizeAttenuation: true,
        depthWrite: false,
      });
      const previewPoints = new THREE.Points(previewGeom, previewMat);
      this.disableReticleRaycast(previewPoints);
      // Source meshes can be hidden by kept-only mode. Parent previews to the
      // visible ModelViewer so retained vertices remain visible over derived
      // geometry, without sharing source geometry/material resources.
      previewPoints.userData.isSelectionPreview = true;
      previewPoints.xb = {...previewPoints.xb, pointerEvents: 'none'};
      this.activeModel.add(previewPoints);
      this.selectionPreviewObjects.add(previewPoints);
      totalPreviewed += selectedLocal.length / 3;
    }

    this.previewVisible = totalPreviewed > 0;
    return totalPreviewed;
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
    if (!this.sculptMesh) {
      return;
    }
    if (USE_DEBUG_SPHERE_BRUSH) {
      this.sculptSphereMaterial?.color?.set(color);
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

    this.ensureDebugSphereCapacity(this.visualStrokePoints.length);
    const radius = Math.max(this.visualBrushRadius, 0.01);
    this._tmpSphereScale.setScalar(radius);

    let count = 0;
    for (const point of this.visualStrokePoints) {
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

    const nextCount = this.visualStrokePoints.length;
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
    this.visualStrokePoints = [];
    if (!this.sculptMesh) {
      return;
    }
    this.overlay.remove(this.sculptMesh);
    if (USE_DEBUG_SPHERE_BRUSH) {
      this.sculptMesh.count = 0;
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
        this.appendVisualStrokePoint(point, 0, 0);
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
        this.appendVisualStrokePoint(point, speed, turnAngle);
      }
    }
    if (!USE_DEBUG_SPHERE_BRUSH) {
      this.rebuildSculptMesh();
    }
  }

  applyStrokeToSelection() {
    if (!this.strokeWorldPoints.length) {
      return false;
    }

    if (this.paintMode === 'discard') {
      this.ensureExplicitKeepMask();
    }

    let changed = 0;
    for (const meta of this.meshMetaByNodePath.values()) {
      const mesh = meta.mesh;
      mesh.getWorldScale(this._tmpScale);
      const avgScale =
        (this._tmpScale.x + this._tmpScale.y + this._tmpScale.z) / 3;
      const localRadius = this.selectionBrushRadius / Math.max(avgScale, 1e-6);
      const radiusSq = localRadius * localRadius;
      const pos = meta.positionAttr.array;
      const stride = meta.positionAttr.itemSize || 3;

      const localStrokePoints = this.strokeWorldPoints.map((point) =>
        mesh.worldToLocal(point.clone())
      );

      for (let i = 0; i < meta.vertexCount; i++) {
        const base = i * stride;
        const vx = pos[base];
        const vy = pos[base + 1];
        const vz = pos[base + 2];

        let touched = false;
        for (const strokePoint of localStrokePoints) {
          const dx = vx - strokePoint.x;
          const dy = vy - strokePoint.y;
          const dz = vz - strokePoint.z;
          if (dx * dx + dy * dy + dz * dz <= radiusSq) {
            touched = true;
            break;
          }
        }
        if (!touched) continue;

        if (this.paintMode === 'keep') {
          if (!this.implicitKeepAll && !meta.selectionMask[i]) {
            meta.selectionMask[i] = true;
            meta.selectedCount += 1;
            changed += 1;
          }
        } else if (meta.selectionMask[i]) {
          meta.selectionMask[i] = false;
          meta.selectedCount -= 1;
          changed += 1;
        }
      }
    }

    this.selectedVertexCount = this.implicitKeepAll
      ? this.totalVertexCount
      : [...this.meshMetaByNodePath.values()].reduce(
          (sum, meta) => sum + meta.selectedCount,
          0
        );

    if (!this.implicitKeepAll && this.selectedVertexCount >= this.totalVertexCount) {
      this.implicitKeepAll = true;
      for (const meta of this.meshMetaByNodePath.values()) {
        meta.selectionMask.fill(false);
        meta.selectedCount = 0;
      }
    }

    return changed > 0;
  }

  resolveWorldPointFromSource(source) {
    if (!source || !this.meshes.length) return null;
    if (xb.core.renderer?.xr?.isPresenting) {
      return source.getWorldPosition(this._tmpWorldPoint).clone();
    }

    this._tmpRotation.identity().extractRotation(source.matrixWorld);
    this._tmpRayDirection.set(0, 0, -1).applyMatrix4(this._tmpRotation).normalize();
    source.getWorldPosition(this._tmpRayOrigin);
    this.raycaster.ray.origin.copy(this._tmpRayOrigin);
    this.raycaster.ray.direction.copy(this._tmpRayDirection);

    const intersections = this.raycaster.intersectObjects(this.meshes, false);
    if (!intersections.length) return null;
    return intersections[0].point.clone();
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
    if (!this.idlePreviewMeshes.length) {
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

    const points = this.getIdlePreviewSources()
      .map((source) => this.resolveWorldPointFromSource(source))
      .filter(Boolean)
      .slice(0, MAX_IDLE_PREVIEW_SPHERES);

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
    const now = performance.now();
    if (!force && now - this.lastStampTimeMs < this.stampIntervalMs) return;
    const worldPoint = this.resolveWorldPointFromSource(source);
    if (!worldPoint) return;

    this.hideIdlePreviewSpheres();
    this.setBrushVisualIdle(false);
    const deltaTimeMs = force ? this.stampIntervalMs : Math.max(now - this.lastStampTimeMs, 1);
    this.appendStrokePoint(worldPoint, deltaTimeMs);
    this.lastStampTimeMs = now;
  }

  onSelectStart(event) {
    if (!this.isDrawMode) return;
    this.isPinching = true;
    this.activePinchSource = event.source.controller;
    this.strokeWorldPoints = [];
    this.visualStrokePoints = [];
    this.filteredStrokePoint = null;
    this.ensureSculptMesh();
    this.sampleDrawFromSource(this.activePinchSource, true);
  }

  onSelecting(event) {
    if (!this.isDrawMode || !this.isPinching) return;
    const source = event.source.controller || this.activePinchSource;
    this.activePinchSource = source;
    this.sampleDrawFromSource(source);
  }

  onSelectEnd(event) {
    if (!this.isDrawMode) return;
    if (!this.activePinchSource || event.source.controller === this.activePinchSource) {
      this.isPinching = false;
      this.activePinchSource = null;
      this.filteredStrokePoint = null;

      const didChange = this.applyStrokeToSelection();
      this.clearSculptMesh();
      this.renderSelectionPreview();

      if (didChange) {
        this.selectionDirty = false;
        this.emitSelectionChanged();
      }

      this.onStatus(
        this.paintMode === 'keep'
          ? `Keep stroke applied. ${this.selectedVertexCount} vertices currently kept.`
          : `Discard stroke applied. ${this.selectedVertexCount} vertices currently kept.`
      );
    }
  }

  update() {
    if (!this.isDrawMode) return;
    if (this.isPinching && this.activePinchSource) {
      this.sampleDrawFromSource(this.activePinchSource);
      return;
    }
    this.updateIdlePreview();
  }
}







