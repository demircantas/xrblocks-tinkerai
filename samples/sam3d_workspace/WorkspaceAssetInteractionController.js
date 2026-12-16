import * as THREE from 'three';
import {WorkspaceAssetOutline} from './WorkspaceAssetOutline.js';
import {findNearFieldAsset} from './WorkspaceNearField.js';

export const DEFAULT_SELECTION_CLICK_MS = 300;
const DOUBLE_SIDED = {isMaterial: true, side: THREE.DoubleSide};

/**
 * Picks workspace assets without adding them to XR Blocks' pointer hit list.
 * UI therefore remains ray-accessible through models; the scene can still
 * select a model when the resolved XR Blocks target is empty.
 */
export class WorkspaceAssetInteractionController {
  constructor({sceneRoot, onSelect = () => {}, clickDurationMs = DEFAULT_SELECTION_CLICK_MS,
    outlinesEnabled = true, outlineOptions, selectionMode = 'nearest', onChoose = () => {},
    nearFieldEnabled = false, nearFieldTolerance = 0.035, nearFieldExitPadding = 0.01} = {}) {
    this.sceneRoot = sceneRoot;
    this.onSelect = onSelect;
    this.onChoose = onChoose;
    this.selectionMode = selectionMode;
    this.nearFieldEnabled = nearFieldEnabled || selectionMode === 'near';
    this.nearFieldTolerance = nearFieldTolerance;
    this.nearFieldExitPadding = nearFieldExitPadding;
    this.outline = outlinesEnabled ? new WorkspaceAssetOutline(sceneRoot, outlineOptions) : null;
    this.clickDurationMs = Number.isFinite(clickDurationMs) && clickDurationMs > 0
      ? clickDurationMs : DEFAULT_SELECTION_CLICK_MS;
    this.raycaster = new THREE.Raycaster();
    this.assets = new Map();
    this.selectionCandidates = new Map();
    this.hoveredByController = new Map();
    this.hoverHitsByController = new Map();
    this.choiceHitsByController = new Map();
    this.selectedAssetId = null;
    this.paintingAssetId = null;
    this._origin = new THREE.Vector3();
    this._direction = new THREE.Vector3();
    this._rotation = new THREE.Matrix4();
  }

  registerAsset(assetId, root, content, {prepareOutline = true} = {}) {
    if (!assetId || !root || !content) return;
    this.unregisterAsset(assetId);
    this.assets.set(assetId, {assetId, root, content});
    if (prepareOutline) this.prepareOutline(assetId);
    this.refreshVisuals();
  }

  unregisterAsset(assetId) {
    const entry = this.assets.get(assetId);
    if (!entry) return;
    this.outline?.removeAsset(assetId);
    this.assets.delete(assetId);
    if (this.selectedAssetId === assetId) this.selectedAssetId = null;
    if (this.paintingAssetId === assetId) this.paintingAssetId = null;
    for (const [controller, hoveredAssetId] of this.hoveredByController) {
      if (hoveredAssetId === assetId) {
        this.hoveredByController.delete(controller);
        this.hoverHitsByController.delete(controller);
      }
    }
    for (const [controller, pending] of this.selectionCandidates) {
      if (pending.assetId === assetId) this.selectionCandidates.delete(controller);
    }
    for (const [controller, choices] of this.choiceHitsByController) {
      this.choiceHitsByController.set(controller, choices.filter((hit) => hit.assetId !== assetId));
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

  beginSelection(controller, {blocked = false, nearestOnly = false, nearPoint = null} = {}) {
    if (!controller) return null;
    this.cancelSelection(controller);
    if (blocked) return null;
    // Pinch acts on the object the user was already hovering. Sampling the
    // ray again at pinch start/end is unstable on tracked hands because the
    // pinch pose can move the aim ray slightly off a small model.
    const cachedHit = this.hoverHitsByController.get(controller);
    const nearHit = !nearestOnly && this.nearFieldEnabled && !this.hoveredByController.has(controller)
      ? findNearFieldAsset(this.assets, nearPoint, this.nearFieldTolerance) : null;
    const chooser = !nearestOnly && this.selectionMode === 'chooser' && !nearHit && !cachedHit?.nearField;
    const choices = chooser ? this.choiceHitsByController.get(controller) ||
      this.collectSelectionHits(this.rayFromController(controller)) : null;
    const candidate = choices ? choices[0]?.assetId : this.hoveredByController.get(controller) || nearHit?.assetId ||
      this.getSelectionHit(this.rayFromController(controller), nearestOnly)?.assetId;
    if (candidate) {
      this.selectionCandidates.set(controller, {
        assetId: candidate,
        choices,
        nearField: !nearestOnly && !!(nearHit || cachedHit?.nearField),
        startedAt: performance.now(),
        inputSource: controller.inputSource,
      });
    }
    return candidate || null;
  }

  endSelection(controller, {released = false, blocked = false} = {}) {
    if (!controller || !this.selectionCandidates.has(controller)) return null;
    const pending = this.selectionCandidates.get(controller);
    this.selectionCandidates.delete(controller);
    if (blocked || !released || !this.isPendingSelectionValid(controller, pending)) return null;
    if (pending.choices?.length > 1) {
      const ids = pending.choices.map(({assetId}) => assetId).filter((id) => this.assets.has(id));
      if (ids.length > 1) {
        this.onChoose(ids, controller);
        return null;
      }
    }
    if (this.selectionMode === 'cycle' && pending.assetId === this.selectedAssetId) return null;
    return this.select(pending.assetId) ? pending.assetId : null;
  }

  isPendingSelectionValid(controller, pending) {
    return controller.visible !== false && controller.userData?.connected !== false &&
      controller.inputSource === pending.inputSource && this.assets.has(pending.assetId) &&
      performance.now() - pending.startedAt <= this.clickDurationMs;
  }

  updatePendingSelections(isSourceAvailable = () => true) {
    for (const [controller, pending] of this.selectionCandidates) {
      if (!isSourceAvailable(controller, pending) || !this.isPendingSelectionValid(controller, pending)) {
        this.selectionCandidates.delete(controller);
      }
    }
  }

  cancelSelection(controller) {
    if (controller) this.selectionCandidates.delete(controller);
  }

  cancelPendingSelections() {
    this.selectionCandidates.clear();
  }

  updateHover(controller, {blocked = false, nearestOnly = false, nearPoint = null} = {}) {
    if (!controller) return null;
    const previous = this.hoveredByController.get(controller) || null;
    if (!blocked && previous && this.selectionCandidates.get(controller)?.assetId === previous) {
      return previous;
    }
    const ray = this.rayFromController(controller);
    let hit = null;
    const previousNear = this.hoverHitsByController.get(controller)?.nearField ? previous : null;
    const nearHit = !blocked && !nearestOnly && this.nearFieldEnabled
      ? findNearFieldAsset(this.assets, nearPoint, this.nearFieldTolerance, previousNear, this.nearFieldExitPadding)
      : null;
    if (nearHit) {
      this.choiceHitsByController.delete(controller);
      hit = nearHit;
    } else if (!blocked && !nearestOnly && this.selectionMode === 'chooser') {
      const choices = this.collectSelectionHits(ray);
      if (choices.length) this.choiceHitsByController.set(controller, choices);
      else this.choiceHitsByController.delete(controller);
      hit = choices[0] || null;
    } else {
      this.choiceHitsByController.delete(controller);
      hit = blocked ? null : this.getSelectionHit(ray, nearestOnly);
    }
    const assetId = hit?.assetId || null;
    if (assetId) this.hoveredByController.set(controller, assetId);
    else this.hoveredByController.delete(controller);
    if (hit) this.hoverHitsByController.set(controller, hit);
    else this.hoverHitsByController.delete(controller);
    if (previous !== assetId) this.refreshVisuals();
    return assetId;
  }

  getHoveredAssetId(controller) {
    return this.hoveredByController.get(controller) || null;
  }

  getHoverDistance(controller) {
    const hit = this.hoverHitsByController.get(controller);
    return hit && !hit.nearField ? hit.distance : null;
  }

  removeController(controller) {
    this.choiceHitsByController.delete(controller);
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
    const next = this.assets.has(assetId) ? assetId : null;
    if (this.selectedAssetId === next) return;
    this.selectedAssetId = next;
    this.refreshVisuals();
  }

  setPaintingAsset(assetId) {
    const next = this.assets.has(assetId) ? assetId : null;
    if (this.paintingAssetId === next) return;
    this.paintingAssetId = next;
    this.refreshVisuals();
  }

  refreshVisuals() {
    if (!this.outline) return;
    const hoveredIds = new Set(this.hoveredByController.values());
    for (const entry of this.assets.values()) {
      const style = entry.assetId === this.paintingAssetId ? 'painting'
        : entry.assetId === this.selectedAssetId ? 'selected'
        : hoveredIds.has(entry.assetId) ? 'hover' : null;
      this.outline.syncAsset(entry.assetId, entry.content, style);
    }
  }

  invalidateOutline(assetId) {
    this.outline?.removeAsset(assetId);
  }

  prepareOutline(assetId) {
    const entry = this.assets.get(assetId);
    if (entry) this.outline?.prepareAsset(assetId, entry.content);
  }

  dispose() {
    for (const assetId of this.assets.keys()) this.unregisterAsset(assetId);
    this.selectionCandidates.clear();
    this.hoveredByController.clear();
    this.hoverHitsByController.clear();
    this.choiceHitsByController.clear();
    this.outline?.dispose();
  }

  pickHit(ray) {
    if (!ray || !this.assets.size) return null;
    this.raycaster.ray.copy(ray);
    let nearest = null;
    const hits = [];
    for (const {assetId, content} of this.assets.values()) {
      if (!isEffectivelyVisible(content)) continue;
      content.updateWorldMatrix(true, true);
      hits.length = 0;
      intersectVisibleAsset(content, this.raycaster, hits);
      for (const hit of hits) {
        if (nearest && hit.distance >= nearest.distance) continue;
        nearest = {assetId, distance: hit.distance, point: hit.point};
      }
    }
    return nearest;
  }

  getSelectionHit(ray, nearestOnly = false) {
    if (nearestOnly || this.selectionMode !== 'cycle') return this.pickHit(ray);
    const candidates = this.collectSelectionHits(ray);
    if (!candidates.length) return null;
    const selectedIndex = candidates.findIndex(({assetId}) => assetId === this.selectedAssetId);
    return candidates[(selectedIndex + 1) % candidates.length];
  }

  collectSelectionHits(ray) {
    if (!ray) return [];
    this.raycaster.ray.copy(ray);
    const candidates = [];
    const hits = [];
    for (const {assetId, content} of this.assets.values()) {
      content.updateWorldMatrix(true, true);
      let nearest = null;
      content.traverseVisible((object) => {
        if (!object.isMesh || !object.material || !object.layers.test(this.raycaster.layers) ||
            !isEffectivelyVisible(object) || hasHelperAncestor(object, content)) return;

        // Raycast against the displayed geometry with a query-only material.
        // Back faces are needed when the ray starts inside a closed mesh.
        const material = object.material;
        const queryMesh = Object.create(object);
        queryMesh.material = Array.isArray(material) ? material.map(() => DOUBLE_SIDED) : DOUBLE_SIDED;
        hits.length = 0;
        queryMesh.raycast(this.raycaster, hits);
        for (const hit of hits) {
          const surface = Array.isArray(material) ? material[hit.face?.materialIndex] : material;
          if (!surface || surface.visible === false) continue;
          if (!nearest || hit.distance < nearest.distance) {
            nearest = {assetId, distance: hit.distance, point: hit.point};
          }
        }
      });
      if (nearest) candidates.push(nearest);
    }
    return candidates.sort((a, b) => a.distance - b.distance ||
      (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));
  }
}

function intersectVisibleAsset(object, raycaster, hits) {
  // Three.js intersects invisible descendants unless the caller prunes them.
  // Kept-only assets can still contain a hidden, full-resolution mesh.
  if (!object.visible || object.userData?.isModelViewerHelper ||
      object.userData?.isWorkspaceAssetSelectionVisual) return;
  if (object.layers.test(raycaster.layers) && object.raycast(raycaster, hits) === false) return;
  for (const child of object.children) intersectVisibleAsset(child, raycaster, hits);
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
