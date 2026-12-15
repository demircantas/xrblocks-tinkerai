import * as THREE from 'three';

const HOVER_COLOR = 0xfbbf24;
const SELECTED_COLOR = 0x22d3ee;
const PAINTING_COLOR = 0xf97316;

/**
 * Picks workspace assets without adding them to XR Blocks' pointer hit list.
 * UI therefore remains ray-accessible through models; the scene can still
 * select a model when the resolved XR Blocks target is empty.
 */
export class WorkspaceAssetInteractionController {
  constructor({sceneRoot, onSelect = () => {}} = {}) {
    this.sceneRoot = sceneRoot;
    this.onSelect = onSelect;
    this.raycaster = new THREE.Raycaster();
    this.assets = new Map();
    this.selectionCandidates = new Map();
    this.hoveredByController = new Map();
    this.hoverHitsByController = new Map();
    this.selectedAssetId = null;
    this.paintingAssetId = null;
    this._origin = new THREE.Vector3();
    this._direction = new THREE.Vector3();
    this._rotation = new THREE.Matrix4();
  }

  registerAsset(assetId, root, content) {
    if (!assetId || !root || !content) return;
    this.unregisterAsset(assetId);
    const visual = new THREE.BoxHelper(root, HOVER_COLOR);
    visual.visible = false;
    visual.renderOrder = 30;
    visual.material.depthTest = false;
    visual.material.depthWrite = false;
    visual.xb = {...visual.xb, pointerEvents: 'none'};
    visual.ignoreReticleRaycast = true;
    visual.userData.isWorkspaceAssetSelectionVisual = true;
    this.sceneRoot.add(visual);
    this.assets.set(assetId, {assetId, root, content, visual});
    this.refreshVisuals();
  }

  unregisterAsset(assetId) {
    const entry = this.assets.get(assetId);
    if (!entry) return;
    entry.visual.removeFromParent();
    entry.visual.geometry.dispose();
    entry.visual.material.dispose();
    this.assets.delete(assetId);
    if (this.selectedAssetId === assetId) this.selectedAssetId = null;
    if (this.paintingAssetId === assetId) this.paintingAssetId = null;
    for (const [controller, hoveredAssetId] of this.hoveredByController) {
      if (hoveredAssetId === assetId) {
        this.hoveredByController.delete(controller);
        this.hoverHitsByController.delete(controller);
      }
    }
    for (const [controller, candidate] of this.selectionCandidates) {
      if (candidate === assetId) this.selectionCandidates.delete(controller);
    }
    this.refreshVisuals();
  }

  pick(ray) {
    return this.pickHit(ray)?.assetId || null;
  }

  rayFromController(controller) {
    if (!controller) return null;
    controller.updateMatrixWorld(true);
    controller.getWorldPosition(this._origin);
    this._rotation.identity().extractRotation(controller.matrixWorld);
    this._direction.set(0, 0, -1).applyMatrix4(this._rotation).normalize();
    return new THREE.Ray(this._origin.clone(), this._direction.clone());
  }

  pickFromController(controller) {
    return this.pick(this.rayFromController(controller));
  }

  beginSelection(controller, {blocked = false} = {}) {
    if (!controller) return null;
    // Pinch acts on the object the user was already hovering. Sampling the
    // ray again at pinch start/end is unstable on tracked hands because the
    // pinch pose can move the aim ray slightly off a small model.
    const candidate = blocked
      ? null
      : this.hoveredByController.get(controller) || this.pickFromController(controller);
    this.selectionCandidates.set(controller, candidate);
    return candidate;
  }

  endSelection(controller, {released = false, blocked = false} = {}) {
    if (!controller || !this.selectionCandidates.has(controller)) return null;
    const candidate = this.selectionCandidates.get(controller);
    this.selectionCandidates.delete(controller);
    if (blocked || !released || !candidate) return null;
    this.select(candidate);
    return candidate;
  }

  cancelSelection(controller) {
    if (controller) this.selectionCandidates.delete(controller);
  }

  cancelPendingSelections() {
    this.selectionCandidates.clear();
  }

  updateHover(controller, {blocked = false} = {}) {
    if (!controller) return null;
    const ray = this.rayFromController(controller);
    const hit = blocked ? null : this.pickHit(ray);
    const assetId = hit?.assetId || null;
    if (assetId) this.hoveredByController.set(controller, assetId);
    else this.hoveredByController.delete(controller);
    if (hit) this.hoverHitsByController.set(controller, hit);
    else this.hoverHitsByController.delete(controller);
    this.refreshVisuals();
    return assetId;
  }

  getHoveredAssetId(controller) {
    return this.hoveredByController.get(controller) || null;
  }

  getHoverDistance(controller) {
    return this.hoverHitsByController.get(controller)?.distance || null;
  }

  removeController(controller) {
    this.selectionCandidates.delete(controller);
    this.hoveredByController.delete(controller);
    this.hoverHitsByController.delete(controller);
    this.refreshVisuals();
  }

  select(assetId) {
    if (!this.assets.has(assetId)) return false;
    this.selectedAssetId = assetId;
    this.paintingAssetId = null;
    this.onSelect(assetId);
    this.refreshVisuals();
    return true;
  }

  setSelectedAsset(assetId) {
    this.selectedAssetId = this.assets.has(assetId) ? assetId : null;
    this.refreshVisuals();
  }

  setPaintingAsset(assetId) {
    this.paintingAssetId = this.assets.has(assetId) ? assetId : null;
    this.refreshVisuals();
  }

  refreshVisuals() {
    const hoveredIds = new Set(this.hoveredByController.values());
    for (const entry of this.assets.values()) {
      const selected = entry.assetId === this.selectedAssetId;
      const painting = entry.assetId === this.paintingAssetId;
      const hovered = hoveredIds.has(entry.assetId);
      entry.visual.visible = selected || painting || hovered;
      if (!entry.visual.visible) continue;
      entry.visual.setFromObject(entry.root);
      entry.visual.material.color.set(
        painting ? PAINTING_COLOR : selected ? SELECTED_COLOR : HOVER_COLOR
      );
    }
  }

  dispose() {
    for (const assetId of this.assets.keys()) this.unregisterAsset(assetId);
    this.selectionCandidates.clear();
    this.hoveredByController.clear();
    this.hoverHitsByController.clear();
  }

  pickHit(ray) {
    if (!ray || !this.assets.size) return null;
    this.raycaster.ray.copy(ray);
    let nearest = null;
    let nearestDistance = Infinity;
    for (const entry of this.assets.values()) {
      entry.content.updateWorldMatrix(true, true);
      const hits = this.raycaster.intersectObject(entry.content, true);
      for (const hit of hits) {
        if (!isEffectivelyVisible(hit.object)) continue;
        if (hasHelperAncestor(hit.object, entry.content)) continue;
        if (hit.distance >= nearestDistance) continue;
        nearest = {assetId: entry.assetId, distance: hit.distance, point: hit.point.clone()};
        nearestDistance = hit.distance;
      }
    }
    return nearest;
  }
}

function isEffectivelyVisible(object) {
  let current = object;
  while (current) {
    if (!current.visible) return false;
    current = current.parent;
  }
  return true;
}

function hasHelperAncestor(object, root) {
  let current = object;
  while (current && current !== root) {
    if (
      current.userData?.isModelViewerHelper ||
      current.userData?.isWorkspaceAssetSelectionVisual
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}
